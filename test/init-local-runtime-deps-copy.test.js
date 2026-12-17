"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { cmdInit, installLocalTrackerApp } = require("../src/commands/init");

const repoRoot = path.join(__dirname, "..");

// Real (not mocked) dependency copy from a small source package, followed by
// an actual run of the installed tracker. This keeps a verifiable end-to-end
// install path without copying the repository's 100+ MB node_modules tree.
test("installLocalTrackerApp copies a real dependency tree and the installed tracker runs", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-init-runtime-deps-"));
  try {
    const source = path.join(tmp, "source");
    const appDir = path.join(tmp, "app");
    await fs.mkdir(path.join(source, "bin"), { recursive: true });
    await fs.mkdir(path.join(source, "src", "lib"), { recursive: true });
    await fs.mkdir(path.join(source, "node_modules", "fake-dep"), { recursive: true });
    await fs.writeFile(path.join(source, "package.json"), JSON.stringify({ name: "tokentracker-plus-cli", version: "0.0.0" }));
    await fs.writeFile(path.join(source, "package-lock.json"), "{}\n");
    await fs.writeFile(path.join(source, "src", "lib", "marker.js"), "module.exports = 'SRC_OK';\n");
    await fs.writeFile(path.join(source, "node_modules", "fake-dep", "package.json"), JSON.stringify({ name: "fake-dep", version: "1.0.0" }));
    await fs.writeFile(path.join(source, "node_modules", "fake-dep", "index.js"), "module.exports = { marker: 'FAKE_DEP_OK' };\n");
    await fs.writeFile(
      path.join(source, "bin", "tracker.js"),
      "const dep = require('fake-dep'); const src = require('../src/lib/marker.js'); process.stdout.write(src + ':' + dep.marker);\n",
    );

    // No injected copier: production fs.cp path, but on a tiny real tree.
    await installLocalTrackerApp({ appDir, packageRoot: source });

    assert.equal(await fs.readFile(path.join(appDir, "node_modules", "fake-dep", "index.js"), "utf8"), "module.exports = { marker: 'FAKE_DEP_OK' };\n");
    assert.equal(await fs.readFile(path.join(appDir, "package-lock.json"), "utf8"), "{}\n");
    const run = spawnSync(process.execPath, [path.join(appDir, "bin", "tracker.js")], { cwd: appDir, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, "SRC_OK:FAKE_DEP_OK");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("production install has no environment-variable dependency-copy bypass", () => {
  const source = fsSync.readFileSync(path.join(repoRoot, "src", "commands", "init.js"), "utf8");
  assert.equal(source.includes("TOKENTRACKER_SKIP_RUNTIME_DEPS_COPY"), false,
    "W08 must not add a production environment-variable bypass for dependency copy");
  assert.equal(source.includes("TOKENTRACKER_SKIP_LOCAL_RUNTIME_COPY"), false,
    "E4-B must not keep a production environment-variable bypass for the runtime copy");
  assert.match(source, /installLocalRuntime = installLocalTrackerApp/,
    "runtime install must remain injectable through the JS API only");
  assert.match(source, /copyRuntimeDependencies\(\{ from: nodeModulesFrom, to: nodeModulesTo, copyFileTree \}\)/,
    "production install must always call the dependency copy step");

  const forbidden = /TOKENTRACKER_SKIP_(LOCAL_RUNTIME_COPY|RUNTIME_DEPS_COPY)/;
  const files = [];
  const collect = (dir) => {
    for (const entry of fsSync.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) collect(full);
      else if (/\.(js|cjs|mjs|ts|json|ya?ml|md)$/.test(entry.name)) files.push(full);
    }
  };
  for (const root of ["src", "bin", "scripts", ".github"]) collect(path.join(repoRoot, root));
  files.push(path.join(repoRoot, "package.json"));
  for (const file of files) {
    assert.equal(forbidden.test(fsSync.readFileSync(file, "utf8")), false,
      `production entry ${path.relative(repoRoot, file)} contains a runtime-copy env bypass`);
  }
});

test("cmdInit still invokes the runtime installer under test-like environment variables", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-init-env-guard-"));
  const prevSkip = process.env.TOKENTRACKER_SKIP_FIRST_SYNC;
  const prevNodeEnv = process.env.NODE_ENV;
  const prevCi = process.env.CI;
  process.env.TOKENTRACKER_SKIP_FIRST_SYNC = "1";
  process.env.NODE_ENV = "test";
  process.env.CI = "1";
  t.after(async () => {
    if (prevSkip === undefined) delete process.env.TOKENTRACKER_SKIP_FIRST_SYNC;
    else process.env.TOKENTRACKER_SKIP_FIRST_SYNC = prevSkip;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevCi === undefined) delete process.env.CI;
    else process.env.CI = prevCi;
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const calls = [];
  await cmdInit(["--yes", "--no-auth", "--no-open"], {
    home: tmp,
    installLocalRuntime: async ({ appDir }) => { calls.push(appDir); },
  });
  assert.equal(calls.length, 1, "test-like env vars must not skip the runtime installer");
});
