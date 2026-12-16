"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { installLocalTrackerApp } = require("../src/commands/init");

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
});
