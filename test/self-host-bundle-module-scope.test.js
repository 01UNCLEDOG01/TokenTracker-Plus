"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test: nodeTest } = require("node:test");
const { spawnSync } = require("node:child_process");

const repoRoot = path.join(__dirname, "..");

// The self-host runtime bundle wrapped the whole edge module inside the
// exported handler (the Deno shim needs an async scope), so every request
// re-evaluated the module - and with it the edge cache maps. The account
// views therefore had NO edge cache on a self-hosted instance: every read
// paid a full aggregation (owner report 2026-12-01). The module is now
// evaluated once per process, like a Deno edge worker.
nodeTest("the self-host edge module is evaluated once per process, so its cache survives requests", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-self-host-scope-"));
  try {
    const build = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "self-host", "local-backend.cjs"), "--prebuild", dir],
      { encoding: "utf8", timeout: 900000 },
    );
    assert.equal(build.status, 0, `prebuild failed: ${build.stderr || build.stdout}`);

    const source = path.join(dir, "tokentracker-account-summary.runtime.cjs");
    const code = fs.readFileSync(source, "utf8");
    assert.match(code, /var compactCache =/, "the account summary bundle must declare its edge cache");
    const probed = code.replace(
      "var compactCache = /* @__PURE__ */ new Map();",
      "var compactCache = (globalThis.__ttModuleScopeProbe = (globalThis.__ttModuleScopeProbe || 0) + 1, /* @__PURE__ */ new Map());",
    );
    assert.notEqual(probed, code, "the probe must patch the cache declaration");

    const patched = path.join(dir, "probed.cjs");
    fs.writeFileSync(patched, probed);
    const previousDeno = globalThis.Deno;
    globalThis.Deno = { env: { get: () => undefined } };
    delete globalThis.__ttModuleScopeProbe;
    try {
      const handler = require(patched);
      assert.equal(typeof handler, "function");
      const call = () => handler(new Request("http://127.0.0.1:1/functions/tokentracker-account-summary")).catch(() => {});
      return Promise.all([call(), call()]).then(() => {
        assert.equal(
          globalThis.__ttModuleScopeProbe,
          1,
          "the edge module must be evaluated once per process, not once per request",
        );
      });
    } finally {
      if (previousDeno === undefined) delete globalThis.Deno;
      else globalThis.Deno = previousDeno;
      delete globalThis.__ttModuleScopeProbe;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
