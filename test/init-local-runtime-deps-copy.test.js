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

// Inject failures in the copy and activation steps without touching
// the user's runtime. The old entry point must still run after either failure.
for (const failure of ["src", "node_modules", "dist", "activate", "rollback"]) {
  test(`runtime refresh preserves the previous installation on ${failure} failure`, async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "tt-runtime-swap-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const appDir = path.join(root, "app");
    const source = path.join(root, "source");
    const entry = path.join("bin", "tracker.js");
    for (const p of [path.join(appDir, "bin"), path.join(source, "bin"),
      path.join(source, "src"), path.join(source, "dashboard", "dist"), path.join(source, "node_modules")]) {
      await fs.mkdir(p, { recursive: true });
    }
    await fs.writeFile(path.join(root, "queue.jsonl"), "unchanged\n");
    await fs.writeFile(path.join(appDir, entry), 'process.stdout.write("old")');
    await fs.writeFile(path.join(source, entry), 'process.stdout.write("new")');
    await fs.writeFile(path.join(source, "package.json"), "{}");
    const rename = fs.rename.bind(fs);
    let attempts = 0;
    t.mock.method(fs, "rename", async (from, to) => {
      if (to === appDir && (failure === "activate" || failure === "rollback")) {
        attempts++;
        if (attempts === 1 || failure === "rollback") throw new Error("activation denied");
      }
      return rename(from, to);
    });
    const copyFileTree = async (from, to, options) => {
      if (path.basename(from) === "src") {
        assert.equal(await fs.readFile(path.join(appDir, entry), "utf8"), 'process.stdout.write("old")');
        await assert.rejects(installLocalTrackerApp({ appDir, packageRoot: source }), /refresh is in progress/);
      }
      if (path.basename(from) === failure) throw new Error("copy denied");
      return fs.cp(from, to, options);
    };
    await assert.rejects(installLocalTrackerApp({ appDir, packageRoot: source, copyFileTree }),
      failure === "rollback" ? /restore.*previous/i : /copy denied|activation denied/);
    const contents = await fs.readdir(root);
    let retained = appDir;
    if (failure === "rollback") {
      assert.equal(attempts, 2);
      const dir = contents.find((item) => item.startsWith(".runtime-"));
      assert.ok(dir);
      retained = path.join(root, dir, "previous");
    } else {
      assert.deepEqual(contents.sort(), ["app", "queue.jsonl", "source"]);
    }
    assert.equal(await fs.readFile(path.join(root, "queue.jsonl"), "utf8"), "unchanged\n");
    const run = spawnSync(process.execPath, [path.join(retained, entry)], { encoding: "utf8" });
    assert.equal(run.status, 0);
    assert.equal(run.stdout, "old");
  });
}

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

  const forbidden = /TOKENTRACKER_SKIP_(LOCAL_RUNTIME_COPY|RUNTIME_DEPS_COPY|FIRST_SYNC|OPENCLAW_CLI)/;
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

test("removed skip env vars no longer alter cmdInit installation or first sync", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-init-env-guard-"));
  const names = ["TOKENTRACKER_SKIP_FIRST_SYNC", "TOKENTRACKER_SKIP_OPENCLAW_CLI", "NODE_ENV", "CI"];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of names) process.env[name] = "1";
  t.after(async () => {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const installs = [];
  const syncs = [];
  const prevWrite = process.stdout.write;
  let output = "";
  try {
    // Capture the multi-byte ANSI banner so it does not interleave with
    // Node 22 child-v8 test runner IPC frames on stdout.
    process.stdout.write = (chunk) => {
      output += String(chunk || "");
      return true;
    };
    await cmdInit(["--yes", "--no-auth", "--no-open"], {
      home: tmp,
      installLocalRuntime: async ({ appDir }) => { installs.push(appDir); },
      firstSyncRunner: async (args) => { syncs.push(args); return null; },
    });
  } finally {
    process.stdout.write = prevWrite;
  }
  assert.equal(installs.length, 1, "removed env vars must not skip runtime install");
  assert.equal(syncs.length, 1, "removed env vars must not skip first sync");
  assert.match(output, /Setup complete!/);
});
