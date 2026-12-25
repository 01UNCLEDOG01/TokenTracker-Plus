"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const pricing = require("../src/lib/pricing");
const matcher = require("../src/lib/pricing/matcher");
const { serveStaticFile } = require("../src/lib/static-server");
const { computeLocalAchievements } = require("../src/lib/local-api");

test("pricing positiveCache memoizes hits, returns defensive copies, and clears on reset/reload", async () => {
  pricing.resetPricingForTests();
  const state = pricing.__getStateForTests();
  assert.equal(state.positiveCache.size, 0);

  const first = pricing.getModelPricing("claude-sonnet-4-6", { source: "claude" });
  assert.ok(first.input > 0);
  assert.equal(state.positiveCache.has("claude\0claude-sonnet-4-6"), true);

  // Mutating a caller object must never poison subsequent cached reads.
  const originalInput = first.input;
  first.input = 999_999;
  const second = pricing.getModelPricing("claude-sonnet-4-6", { source: "claude" });
  assert.equal(second.input, originalInput);

  // Info cache and positiveCache share entries without duplicate lookup drift.
  const info = pricing.getModelPricingInfo("claude-sonnet-4-6", { source: "claude" });
  assert.equal(info.status, "priced");
  assert.equal(info.input, originalInput);

  pricing.resetPricingForTests();
  assert.equal(state.positiveCache.size, 0);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tt-pos-cache-"));
  try {
    const cachePath = path.join(dir, "pricing.json");
    pricing.getModelPricing("gpt-4o");
    assert.equal(state.positiveCache.has("gpt-4o"), true);
    await pricing.ensurePricingLoaded({
      cachePath,
      fetchImpl: async () => ({
        "gpt-4o": { input_cost_per_token: 4e-6, output_cost_per_token: 20e-6 },
      }),
    });
    assert.equal(state.positiveCache.has("gpt-4o"), false);
    assert.equal(pricing.getModelPricing("gpt-4o").input, 4);
    assert.equal(state.positiveCache.has("gpt-4o"), true);
  } finally {
    pricing.resetPricingForTests();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("matcher indexed LiteLLM and compiled fuzzy paths preserve multi-slash prefix-strip, tie-break, and bounds", () => {
  const litellm = {
    "openrouter/vendor-z/shared-model": { input: 9, output: 18 },
    "openrouter/vendor-a/shared-model": { input: 1.5, output: 6 },
    "azure/eu/multi-seg-model": { input: 2.25, output: 9 },
    "gpt-5.99-custom": { input: 5, output: 15 },
  };
  const curated = {
    exact: {
      "claude-fable-5-2": { input: 8, output: 40 },
      "alt-sku": { input: 12, output: 60 },
    },
    alias: {},
    fuzzy: [{ match: "fable-5.2", ref: "claude-fable-5-2" }],
  };

  for (let round = 0; round < 3; round += 1) {
    // Preserve fork's lexicographically smallest key tie-break for prefix-strip.
    const prefixHit = matcher.lookupPricing("shared-model", { curated, litellm });
    assert.equal(prefixHit.hit, true);
    assert.equal(prefixHit.source, "litellm:prefix-strip");
    assert.equal(prefixHit.value.input, 1.5);

    // Multi-slash suffix ("eu/multi-seg-model" matching "azure/eu/multi-seg-model").
    const multiSlash = matcher.lookupPricing("eu/multi-seg-model", { curated, litellm });
    assert.equal(multiSlash.hit, true);
    assert.equal(multiSlash.source, "litellm:prefix-strip");
    assert.equal(multiSlash.value.input, 2.25);

    const fuzzyBounded = matcher.lookupPricing("Claude Fable 5.2", { curated, litellm });
    assert.equal(fuzzyBounded.hit, true);
    assert.equal(fuzzyBounded.source, "curated:fuzzy");

    const datedRejected = matcher.lookupPricing("claude-fable-5-20250901", { curated, litellm });
    assert.equal(datedRejected.hit, false);

    const healthcareBlocked = matcher.lookupPricing("gpt-5.99-custom-healthcare", { curated, litellm });
    assert.equal(healthcareBlocked.hit, false);
  }

  // Same-length in-place mutation of curated.fuzzy must invalidate compiled cache.
  curated.fuzzy[0] = { match: "alt-sku-needle", ref: "alt-sku" };
  const mutated = matcher.lookupPricing("my-alt-sku-needle", { curated, litellm });
  assert.equal(mutated.hit, true);
  assert.equal(mutated.value.input, 12);
});

test("serveStaticFile caches injected localRuntimeConfig index.html, compresses with gzip, and invalidates on edit", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tt-runtime-html-cache-"));
  const indexFile = path.join(dir, "index.html");
  const padding = "<!-- dashboard shell padding -->".repeat(60);
  const initialHtml = `<!doctype html><html><head><title>v1</title><script type="module" src="/app.js"></script></head><body>${padding}</body></html>`;
  await fs.writeFile(indexFile, initialHtml);

  const originalOpen = fs.open;
  let readFileCalls = 0;
  fs.open = async (target, ...args) => {
    const handle = await originalOpen(target, ...args);
    if (target === indexFile) {
      const origRead = handle.readFile.bind(handle);
      handle.readFile = async (...readArgs) => {
        readFileCalls += 1;
        return origRead(...readArgs);
      };
    }
    return handle;
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const served = await serveStaticFile(dir, url.pathname, res, {
      localRuntimeConfig: true,
      acceptEncoding: req.headers["accept-encoding"] || "",
    });
    if (!served) res.writeHead(404).end();
  });

  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    const r1 = await fetch(`${base}/index.html`, { headers: { "accept-encoding": "gzip" } });
    const body1 = await r1.text();
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get("cache-control"), "no-store");
    assert.equal(r1.headers.get("content-encoding"), "gzip");
    assert.equal(r1.headers.get("vary"), "Accept-Encoding");
    assert.ok(body1.includes("<title>v1</title>"));
    assert.ok(body1.indexOf("/api/runtime-config.js") < body1.indexOf('type="module"'));
    assert.equal(readFileCalls, 1);

    const r2 = await fetch(`${base}/index.html`, { headers: { "accept-encoding": "identity" } });
    assert.equal(r2.headers.get("content-encoding"), null);
    assert.equal(r2.headers.get("cache-control"), "no-store");
    assert.equal(await r2.text(), body1);
    assert.equal(readFileCalls, 1);

    const updatedHtml = initialHtml.replace("<title>v1</title>", "<title>v2-updated</title>");
    await fs.writeFile(indexFile, updatedHtml);
    const r3 = await fetch(`${base}/index.html`, { headers: { "accept-encoding": "gzip" } });
    const body3 = await r3.text();
    assert.ok(body3.includes("<title>v2-updated</title>"));
    assert.equal(readFileCalls, 2);
  } finally {
    fs.open = originalOpen;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("computeLocalAchievements memoizes repeated hour_start timezone lookups without changing DST or fallback results", () => {
  const originalFormatToParts = Intl.DateTimeFormat.prototype.formatToParts;
  let formatCalls = 0;
  Intl.DateTimeFormat.prototype.formatToParts = function patchedFormatToParts(...args) {
    formatCalls += 1;
    return originalFormatToParts.apply(this, args);
  };

  try {
    const hours = [
      "2026-11-01T08:00:00Z", // 01:00 PDT before DST fall-back
      "2026-11-01T09:00:00Z", // 01:00 PST repeated DST hour
      "2026-11-01T10:00:00Z", // 02:00 PST
      "2026-11-01T11:00:00Z", // 03:00 PST
      "2026-11-01T12:00:00Z", // 04:00 PST
      "2026-11-01T15:00:00Z", // 07:00 PST
    ];
    const rows = Array.from({ length: 200 }, (_, i) => ({
      source: i % 2 === 0 ? "claude" : "codex",
      model: `model-${i % 5}`,
      hour_start: hours[i % hours.length],
      total_tokens: 100,
    }));

    const first = computeLocalAchievements(rows, [], {
      timeZoneContext: { timeZone: "America/Los_Angeles", offsetMinutes: -480 },
    });
    assert.ok(formatCalls <= hours.length, `expected <= ${hours.length} formatToParts calls, got ${formatCalls}`);

    const callsAfterFirst = formatCalls;
    const second = computeLocalAchievements(rows, [], {
      timeZoneContext: { timeZone: "America/Los_Angeles", offsetMinutes: -480 },
    });
    assert.deepEqual(second, first);
    assert.equal(formatCalls, callsAfterFirst);

    const fallback = computeLocalAchievements(rows, [], {
      timeZoneContext: { timeZone: "Invalid/No_Such_Zone", offsetMinutes: -480 },
    });
    assert.equal(fallback.find((b) => b.id === "night_owl").metric_value, first.find((b) => b.id === "night_owl").metric_value);
  } finally {
    Intl.DateTimeFormat.prototype.formatToParts = originalFormatToParts;
  }
});

test("timezone memo keeps 17,520 half-hour buckets warm across passes", () => {
  const originalFormatToParts = Intl.DateTimeFormat.prototype.formatToParts;
  let formatCalls = 0;
  Intl.DateTimeFormat.prototype.formatToParts = function patchedFormatToParts(...args) {
    formatCalls += 1;
    return originalFormatToParts.apply(this, args);
  };

  try {
    const start = Date.parse("2025-01-01T00:00:00Z");
    const rows = Array.from({ length: 17_520 }, (_, i) => ({
      source: "claude",
      model: "model-a",
      hour_start: new Date(start + i * 30 * 60_000).toISOString(),
      total_tokens: 1,
    }));
    const context = { timeZoneContext: { timeZone: "Asia/Kolkata", offsetMinutes: 330 } };

    computeLocalAchievements(rows, [], context);
    assert.ok(formatCalls > 0);
    const callsAfterFirst = formatCalls;
    computeLocalAchievements(rows, [], context);
    assert.equal(formatCalls, callsAfterFirst);
  } finally {
    Intl.DateTimeFormat.prototype.formatToParts = originalFormatToParts;
  }
});
