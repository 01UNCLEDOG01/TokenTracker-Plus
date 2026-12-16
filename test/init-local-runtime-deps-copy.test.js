"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { installLocalTrackerApp } = require("../src/commands/init");

const repoRoot = path.join(__dirname, "..");

// Keeps the production dependency-copy path covered after unrelated fixtures
// opt out of that heavy copy. The copy invocation is asserted without repeating
// a 100+ MB filesystem copy in every init fixture.
test("installLocalTrackerApp invokes runtime dependency copy when not skipped", async (t) => {
  const previous = process.env.TOKENTRACKER_SKIP_RUNTIME_DEPS_COPY;
  delete process.env.TOKENTRACKER_SKIP_RUNTIME_DEPS_COPY;
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-init-runtime-deps-"));
  const nodeModulesFrom = path.join(repoRoot, "node_modules");
  const dependencyCopies = [];
  t.mock.method(fs, "cp", async (source, destination, options) => {
    if (path.resolve(String(source)) === path.resolve(nodeModulesFrom)) {
      dependencyCopies.push({ source, destination, options });
    }
    // Other copies are asserted by init-local-runtime-reinstall.test.js; this
    // fixture only verifies the dependency-copy invocation.
  });
  try {
    const appDir = path.join(tmp, "app");
    await installLocalTrackerApp({ appDir });

    assert.equal(dependencyCopies.length, 1, "production init must still copy runtime dependencies");
    assert.equal(
      path.resolve(String(dependencyCopies[0].destination)),
      path.join(appDir, "node_modules"),
    );
    assert.equal(dependencyCopies[0].options?.recursive, true);
    // The install still writes its markers after the copy step.
    await fs.stat(path.join(appDir, "package.json"));
    await fs.stat(path.join(appDir, "package-lock.json"));
  } finally {
    if (previous === undefined) delete process.env.TOKENTRACKER_SKIP_RUNTIME_DEPS_COPY;
    else process.env.TOKENTRACKER_SKIP_RUNTIME_DEPS_COPY = previous;
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
