const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs/promises");
const { spawn, spawnSync } = require("node:child_process");
const http = require("node:http");
const { test } = require("node:test");
const publicAnon = [Buffer.from('{"alg":"HS256"}').toString("base64url"),
  Buffer.from('{"role":"anon"}').toString("base64url"), "test-signature"].join(".");
const { installLocalTrackerApp } = require("../src/commands/init");

const repoRoot = path.join(__dirname, "..");

function lightDependencyCopier(t, { skipDashboard = false } = {}) {
  const links = [];
  t.after(async () => {
    for (const link of links) {
      try {
        const st = await fs.lstat(link);
        if (st.isSymbolicLink()) await fs.unlink(link);
      } catch {}
    }
  });
  return async (source, destination, options) => {
    if (skipDashboard && path.resolve(String(source)) === path.join(repoRoot, "dashboard", "dist")) {
      return; // reinstall fixture does not exercise dashboard assets
    }
    if (path.resolve(String(source)) === path.join(repoRoot, "node_modules")) {
      // Real, lightweight dependency tree: link to the checked-out packages
      // instead of copying 100+ MB; never dereference during cleanup.
      await fs.symlink(source, destination, process.platform === "win32" ? "junction" : "dir");
      links.push(destination);
      return;
    }
    return fs.cp(source, destination, options);
  };
}

function runTracker(args, env) {
  return spawnSync(process.execPath, [path.join(repoRoot, "bin", "tracker.js"), ...args], {
    cwd: repoRoot,
    env,
    encoding: "utf8",
  });
}

// Child-process harness: keeps process isolation and the real CLI env contract.
// It installs a real local runtime with src/bin copied and dependencies linked,
// so first sync runs the checked-out tracker instead of falling back to npx.
async function writeInitHarness(tmp) {
  const harness = path.join(tmp, "e4b-init-harness.cjs");
  await fs.writeFile(harness, [
    "const fs = require('node:fs/promises');",
    "const path = require('node:path');",
    `const repoRoot = ${JSON.stringify(repoRoot)};`,
    `const { cmdInit, installLocalTrackerApp } = require(${JSON.stringify(path.join(repoRoot, "src", "commands", "init.js"))});`,
    "const copyFileTree = async (source, destination, options) => {",
    "  const from = path.resolve(String(source));",
    "  if (from === path.join(repoRoot, 'node_modules')) {",
    "    await fs.symlink(source, destination, process.platform === 'win32' ? 'junction' : 'dir');",
    "    return;",
    "  }",
    "  if (from === path.join(repoRoot, 'dashboard', 'dist')) return;",
    "  return fs.cp(source, destination, options);",
    "};",
    "cmdInit(['--yes', '--no-auth', '--no-open', '--base-url', process.env.TT_TEST_BASE_URL], {",
    "  installLocalRuntime: ({ appDir }) => installLocalTrackerApp({ appDir, packageRoot: repoRoot, copyFileTree }),",
    "}).catch((error) => { console.error(error); process.exitCode = 1; });",
    "",
  ].join("\n"), "utf8");
  return harness;
}

function runLocalTracker(trackerBinPath, args, env) {
  return spawnSync(process.execPath, [trackerBinPath, ...args], {
    cwd: repoRoot,
    env,
    encoding: "utf8",
  });
}

test("init first sync keeps local data and credentials without uploading when not opted in", { timeout: 600_000 }, async (t) => {
  let uploads = 0;
  const server = http.createServer((_req, res) => {
    uploads += 1;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ inserted: 1, skipped: 0 }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  for (const enabled of [null, false]) {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-init-cloud-off-"));
    try {
      const trackerDir = path.join(tmp, ".tokentracker", "tracker");
      await fs.mkdir(trackerDir, { recursive: true });
      const prefPath = path.join(trackerDir, "cloud-sync-pref.json");
      if (enabled !== null) await fs.writeFile(prefPath, JSON.stringify({ enabled }));
      const baseUrl = `http://127.0.0.1:${server.address().port}`;
      await fs.writeFile(path.join(trackerDir, "config.json"), JSON.stringify({ baseUrl, anonKey: publicAnon,
        deviceToken: "fixture-token", deviceTokenBaseUrl: baseUrl }));
      const row = { source: "fixture", model: "fixture-model", hour_start: "2026-10-01T00:00:00Z", input_tokens: 20, output_tokens: 0, total_tokens: 20 };
      await fs.writeFile(path.join(trackerDir, "queue.jsonl"), JSON.stringify(row) + "\n");
      const env = {
        ...process.env, HOME: tmp, USERPROFILE: tmp, CODEX_HOME: path.join(tmp, ".codex"),
        APPDATA: path.join(tmp, "AppData", "Roaming"), LOCALAPPDATA: path.join(tmp, "AppData", "Local"),
        OPENCODE_CONFIG_DIR: path.join(tmp, ".config", "opencode"),
      };
      delete env.TOKENTRACKER_LOCAL_SYNC_ATTEMPT_ID;
      // This fixture asserts local data/credential preservation, not the
      // installed runtime copy; skip it via the JS DI harness, not an env flag.
      env.TT_TEST_BASE_URL = baseUrl;
      const harness = await writeInitHarness(tmp);
      const result = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [harness], { cwd: repoRoot, env });
        let output = "";
        child.stdout.on("data", (chunk) => { output += chunk; });
        child.stderr.on("data", (chunk) => { output += chunk; });
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, output }));
      });
      assert.equal(result.code, 0, result.output);
      assert.equal(uploads, 0, "initial local collection must not imply cloud opt-in");
      assert.match(await fs.readFile(path.join(trackerDir, "queue.jsonl"), "utf8"), /"total_tokens":20/);
      assert.equal(JSON.parse(await fs.readFile(path.join(trackerDir, "config.json"), "utf8")).deviceToken, "fixture-token");
      assert.equal(await fs.readFile(prefPath, "utf8").catch(() => null), enabled === null ? null : JSON.stringify({ enabled }));
      // The harness linked, not copied, the dependency tree; remove the link
      // before recursively deleting the temporary home.
      const linkedDeps = path.join(trackerDir, "app", "node_modules");
      try {
        const stat = await fs.lstat(linkedDeps);
        if (stat.isSymbolicLink()) await fs.unlink(linkedDeps);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      await fs.stat(path.join(trackerDir, "app", "bin", "tracker.js"));
    } finally {
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }
});

test("init can rerun from installed local runtime without self-deleting app source", { timeout: 600_000 }, async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-init-local-runtime-"));
  const env = {
    ...process.env,
    HOME: tmp,
    USERPROFILE: tmp,
    APPDATA: path.join(tmp, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(tmp, "AppData", "Local"),
    CODEX_HOME: path.join(tmp, ".codex"),
    OPENCODE_CONFIG_DIR: path.join(tmp, ".config", "opencode"),
  };
  delete env.TOKENTRACKER_DEVICE_TOKEN;
  const installedAppDir = path.join(tmp, ".tokentracker", "tracker", "app");
  const installedNodeModules = path.join(installedAppDir, "node_modules");
  const copyFileTree = lightDependencyCopier(t, { skipDashboard: true });
  try {
    await fs.mkdir(env.CODEX_HOME, { recursive: true });
    await fs.writeFile(path.join(env.CODEX_HOME, "config.toml"), "# empty\n", "utf8");

    // First install uses injected file-tree copier (real src/dashboard copy,
    // lightweight real dependency link); production path is unchanged.
    await installLocalTrackerApp({ appDir: installedAppDir, copyFileTree });
    const trackerBinPath = path.join(installedAppDir, "bin", "tracker.js");
    await fs.stat(trackerBinPath);

    const secondInit = runLocalTracker(
      trackerBinPath,
      ["init", "--yes", "--no-auth", "--no-open", "--base-url", "https://example.invalid", "--anon-key", publicAnon],
      env,
    );
    assert.equal(
      secondInit.status,
      0,
      `expected local runtime init to succeed\nstdout:\n${secondInit.stdout}\nstderr:\n${secondInit.stderr}`,
    );
    await fs.stat(path.join(installedAppDir, "src", "commands", "init.js"));
  } finally {
    // Never let recursive rm follow the link into the source checkout.
    try {
      const st = await fs.lstat(installedNodeModules);
      if (st.isSymbolicLink()) await fs.unlink(installedNodeModules);
    } catch {}
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("installLocalTrackerApp replaces stale installed runtime and writes a package marker", async (t) => {
  const copyFileTree = lightDependencyCopier(t);
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-runtime-refresh-"));
  try {
    const appDir = path.join(tmp, "app");
    await fs.mkdir(path.join(appDir, "src", "lib"), { recursive: true });
    await fs.mkdir(path.join(appDir, "bin"), { recursive: true });
    await fs.writeFile(path.join(appDir, "src", "lib", "cursor-config.js"), "stale parser\n", "utf8");
    await fs.writeFile(path.join(appDir, "bin", "tracker.js"), "stale bin\n", "utf8");
    const obsolete = path.join(appDir, "src", "lib", "removed-in-source.js");
    await fs.writeFile(obsolete, "obsolete\n", "utf8");

    await installLocalTrackerApp({ appDir, copyFileTree });

    const copiedParser = await fs.readFile(path.join(appDir, "src", "lib", "cursor-config.js"), "utf8");
    const marker = JSON.parse(await fs.readFile(path.join(appDir, "package.json"), "utf8"));
    assert.notEqual(copiedParser, "stale parser\n");
    await assert.rejects(fs.stat(obsolete), { code: "ENOENT" }, "stale files missing from source must be removed");
    assert.equal(marker.name, "tokentracker-plus-cli");
    assert.equal(typeof marker.version, "string");
    assert.equal(
      await fs.readFile(path.join(appDir, "package-lock.json"), "utf8"),
      await fs.readFile(path.join(repoRoot, "package-lock.json"), "utf8"),
      "runtime refresh must retain an available source lockfile for mirror verification",
    );
    await fs.stat(path.join(appDir, "src", "lib", "codex-context-breakdown.js"));
    await fs.stat(path.join(appDir, "dashboard", "dist", "index.html"));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("runtime refresh accepts a source package without a lockfile", async (context) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-runtime-no-lock-"));
  const originalRead = fs.readFile.bind(fs);
  const sourceLock = path.join(repoRoot, "package-lock.json");
  // The assertion is about lockfile fallback, not the runtime copy itself.
  context.mock.method(fs, "cp", async () => {});
  context.mock.method(fs, "readFile", async (file, ...args) => {
    if (path.resolve(String(file)) === path.resolve(sourceLock)) {
      throw Object.assign(new Error("source package has no lockfile"), { code: "ENOENT" });
    }
    return originalRead(file, ...args);
  });
  try {
    const appDir = path.join(tmp, "app");
    await installLocalTrackerApp({ appDir });
    await fs.stat(path.join(appDir, "package.json"));
    await assert.rejects(fs.stat(path.join(appDir, "package-lock.json")), { code: "ENOENT" });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("runtime refresh reports a destination lockfile write failure", async (context) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-runtime-lock-error-"));
  const appDir = path.join(tmp, "app");
  let destinationLock;
  // The assertion is about destination lockfile write failure, not the
  // runtime copy itself.
  context.mock.method(fs, "cp", async (source, destination) => {
    if (source === path.join(repoRoot, "src")) {
      destinationLock = path.join(path.dirname(destination), "package-lock.json");
    }
  });
  const originalWrite = fs.writeFile.bind(fs);
  context.mock.method(fs, "writeFile", async (file, ...args) => {
    if (destinationLock && path.resolve(String(file)) === path.resolve(destinationLock)) {
      throw Object.assign(new Error("lockfile write denied"), { code: "EACCES" });
    }
    return originalWrite(file, ...args);
  });
  try {
    await assert.rejects(installLocalTrackerApp({ appDir }), { code: "EACCES" });
    await assert.rejects(fs.stat(appDir), { code: "ENOENT" });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
