"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  fetchAihotModels,
  parseAihotBoard,
  stripTags,
  cachePath,
  CACHE_TTL_MS,
  SCHEMA,
} = require("../src/lib/aihot-models");

function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-aihot-models-"));
  fs.mkdirSync(path.join(home, ".tokentracker"), { recursive: true });
  return home;
}

function cleanup(home) {
  fs.rmSync(home, { recursive: true, force: true });
}

// AIHOT server-renders one <tr data-slug=...> per model with eight cells:
// rank / model+provider / release date / eval coverage / three ¥ prices / score.
function rowHtml({
  slug, rank, name, provider, date = "2026-09-22", evals = 55, coverage = 100,
  cachePrice = "¥1.33", inputPrice = "¥26.61", outputPrice = "¥133.06", score = 73.8,
}) {
  return `<tr data-slug="${slug}" class="group cursor-pointer border-b border-line">`
    + `<td class="py-2.5"><span class="mono">${rank}</span></td>`
    + `<td class="px-2"><span><a href="/leaderboard/${slug}"><strong>${name}</strong></a></span>`
    + `<small class="hidden side:block">${provider}</small>`
    + `<small class="block side:hidden">${provider} · 9月22日 上线</small></td>`
    + `<td class="hidden side:table-cell"><time dateTime="${date}">${date}</time></td>`
    + `<td class="hidden"><span class="num">${evals} 项评测</span><span>覆盖 ${coverage}%</span></td>`
    + `<td class="mono hidden side:table-cell">${cachePrice}</td>`
    + `<td class="mono hidden wide:table-cell">${inputPrice}</td>`
    + `<td class="mono hidden wide:table-cell">${outputPrice}</td>`
    + `<td class="mono">${score} 覆盖 ${coverage}%</td></tr>`;
}

function boardHtml(rows) {
  return `<html><body><table><tbody>${rows.join("")}</tbody></table></body></html>`;
}

test("stripTags removes markup and decodes common entities", () => {
  assert.equal(stripTags("<strong>A &amp; B</strong>  x"), "A & B x");
});

test("parseAihotBoard reads every field from the server-rendered rows", () => {
  const rows = parseAihotBoard(boardHtml([
    rowHtml({ slug: "claude-opus-5-5", rank: "01", name: "Claude Opus 5.5", provider: "Anthropic", score: 73.8 }),
    rowHtml({ slug: "gpt-6-astra", rank: "02", name: "GPT-6 Astra", provider: "OpenAI", date: "2026-09-03", evals: 50, coverage: 95, cachePrice: "¥6.65", inputPrice: "¥66.53", outputPrice: "¥332.64", score: 71.6 }),
  ]));

  assert.equal(rows.length, 2);
  const [first, second] = rows;
  assert.equal(first.rank, 1);
  assert.equal(first.model, "claude-opus-5-5");
  assert.equal(first.display_name, "Claude Opus 5.5");
  assert.equal(first.provider, "Anthropic");
  assert.equal(first.score, 73.8);
  assert.equal(first.release_date, "2026-09-22");
  assert.equal(first.eval_count, 55);
  assert.equal(first.eval_coverage_percent, 100);
  assert.equal(first.cache_per_million_cny, 1.33);
  assert.equal(first.input_per_million_cny, 26.61);
  assert.equal(first.output_per_million_cny, 133.06);
  assert.equal(second.provider, "OpenAI");
  assert.equal(second.release_date, "2026-09-03");
  assert.equal(second.eval_coverage_percent, 95);
  assert.equal(second.input_per_million_cny, 66.53);
});

test("parseAihotBoard sorts by score and re-ranks, skipping unscored rows", () => {
  const rows = parseAihotBoard(boardHtml([
    rowHtml({ slug: "lower", rank: "01", name: "Lower Score", provider: "A", score: 50 }),
    rowHtml({ slug: "higher", rank: "02", name: "Higher Score", provider: "B", score: 80 }),
    // A row without a score (page under maintenance cell, etc.) must not rank.
    `<tr data-slug="broken"><td>03</td><td><strong>Broken</strong></td></tr>`,
  ]));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].model, "higher");
  assert.equal(rows[0].rank, 1);
  assert.equal(rows[1].model, "lower");
  assert.equal(rows[1].rank, 2);
});

test("parseAihotBoard throws when the markup no longer matches (stale-cache path)", () => {
  assert.throws(() => parseAihotBoard("<html><body>maintenance</body></html>"));
});

test("categories whitelist, per-category cache paths and source urls", async () => {
  const { categoryKey, categorySourceUrl, CATEGORIES } = require("../src/lib/aihot-models");
  assert.deepEqual(Object.keys(CATEGORIES), ["overall", "coding", "reasoning", "professional", "knowledge"]);
  assert.equal(categoryKey("coding"), "coding");
  assert.equal(categoryKey("nonsense"), "overall");
  assert.equal(categorySourceUrl("overall"), "https://aihot.news/leaderboard");
  assert.equal(categorySourceUrl("coding"), "https://aihot.news/leaderboard/category/coding");
  const home = sandbox();
  try {
    assert.ok(cachePath(home, "overall").endsWith("aihot-models-cache.json"));
    assert.ok(cachePath(home, "coding").endsWith("aihot-models-cache-coding.json"));
    // A coding fetch writes its own cache file, not the overall one.
    const html = boardHtml([rowHtml({ slug: "c-1", rank: "01", name: "Coder One", provider: "L", score: 60 })]);
    const r = await fetchAihotModels({ home, category: "coding", fetchImpl: async () => ({ ok: true, status: 200, text: async () => html }) });
    assert.equal(r.category, "coding");
    assert.equal(r.category_label, "编程");
    assert.equal(r.items[0].display_name, "Coder One");
    assert.ok(fs.existsSync(cachePath(home, "coding")));
    assert.ok(!fs.existsSync(cachePath(home, "overall")));
  } finally {
    cleanup(home);
  }
});

test("fetchAihotModels caches by TTL, serves stale on fetch failure, and honors force", async () => {
  const home = sandbox();
  try {
    const goodHtml = boardHtml([rowHtml({ slug: "m-1", rank: "01", name: "Model One", provider: "L1", score: 70 })]);
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      if (calls === 1) return { ok: true, status: 200, text: async () => goodHtml };
      throw new Error("network down");
    };

    const first = await fetchAihotModels({ home, fetchImpl });
    assert.equal(first.stale, false);
    assert.equal(first.items.length, 1);
    assert.equal(first.items[0].display_name, "Model One");
    assert.equal(first.source_url, "https://aihot.news/leaderboard");
    assert.equal(calls, 1);

    // Within the TTL the cache answers without a network call.
    const cached = await fetchAihotModels({ home, fetchImpl });
    assert.equal(cached.stale, false);
    assert.equal(cached.items.length, 1);
    assert.equal(calls, 1);
    assert.equal(CACHE_TTL_MS, 6 * 60 * 60 * 1000);

    // Force refresh with a failing network serves the cached snapshot as stale.
    const stale = await fetchAihotModels({ home, fetchImpl, force: true });
    assert.equal(stale.stale, true);
    assert.equal(stale.items.length, 1);
    assert.equal(stale.schema, SCHEMA);
    assert.ok(fs.existsSync(cachePath(home)));
  } finally {
    cleanup(home);
  }
});

test("serveStaleImmediately answers from the expired snapshot and refreshes behind it", async () => {
  const home = sandbox();
  try {
    const goodHtml = boardHtml([rowHtml({ slug: "m-1", rank: "01", name: "Model One", provider: "L1", score: 70 })]);
    await fetchAihotModels({ home, nowMs: 1000, fetchImpl: async () => ({ ok: true, status: 200, text: async () => goodHtml }) });

    let calls = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const served = await fetchAihotModels({
      home,
      category: "overall",
      nowMs: 1000 + 2 * CACHE_TTL_MS,
      serveStaleImmediately: true,
      fetchImpl: async () => {
        calls += 1;
        await gate;
        return { ok: true, status: 200, text: async () => goodHtml };
      },
    });
    assert.equal(served.stale, false);
    assert.equal(served.items.length, 1);
    assert.equal(served.category, "overall");
    // 刷新推迟到响应之后才起（见 refreshLater）
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(calls, 1, "the refresh runs in the background");

    // Single-flight: a concurrent request rides the refresh already in progress.
    const again = await fetchAihotModels({
      home,
      category: "overall",
      nowMs: 1000 + 2 * CACHE_TTL_MS + 1,
      serveStaleImmediately: true,
      fetchImpl: async () => { calls += 1; return { ok: true, status: 200, text: async () => goodHtml }; },
    });
    assert.equal(again.items.length, 1);
    assert.equal(calls, 1);

    release();
    await new Promise((resolve) => setTimeout(resolve, 10));
  } finally {
    cleanup(home);
  }
});

test("a cold failure is not retried inside the cooldown window", async () => {
  const home = sandbox();
  try {
    let calls = 0;
    const failing = async () => { calls += 1; throw new Error("offline"); };
    const first = await fetchAihotModels({ home, nowMs: 1000, serveStaleImmediately: true, fetchImpl: failing });
    assert.match(first.error, /offline/);
    assert.deepEqual(first.items, []);
    assert.equal(calls, 1);

    const second = await fetchAihotModels({ home, nowMs: 2000, serveStaleImmediately: true, fetchImpl: failing });
    assert.match(second.error, /offline/);
    assert.equal(calls, 1, "no second upstream attempt inside the cooldown");
    assert.ok(second.retry_after_ms > 0);

    // 用户点刷新（force）必须仍然打到上游。
    await fetchAihotModels({ home, nowMs: 2000, force: true, serveStaleImmediately: true, fetchImpl: failing });
    assert.equal(calls, 2, "force bypasses the cooldown");
  } finally {
    cleanup(home);
  }
});

test("fetchAihotModels reports an empty board with an error when nothing is cached", async () => {
  const home = sandbox();
  try {
    const result = await fetchAihotModels({ home, fetchImpl: async () => { throw new Error("down"); } });
    assert.equal(result.available !== false, true);
    assert.equal(Array.isArray(result.items), true);
    assert.equal(result.items.length, 0);
    assert.equal(result.stale, false);
    assert.match(result.error, /down/);
  } finally {
    cleanup(home);
  }
});

test("all five category requests use literal trusted URLs and fixed cache names", async (t) => {
  const { categoryKey, categorySourceUrl, CATEGORIES } = require("../src/lib/aihot-models");
  const home = sandbox();
  t.after(() => cleanup(home));
  const html = boardHtml([rowHtml({ slug: "fixture-model", rank: "01", name: "Fixture Model", provider: "Fixture Lab" })]);
  for (const category of Object.keys(CATEGORIES)) {
    const expected = category === "overall" ? "https://aihot.news/leaderboard" : "https://aihot.news/leaderboard/category/" + category;
    const response = await fetchAihotModels({
      home, category, force: true,
      fetchImpl: async (url, init) => {
        assert.equal(url, expected);
        assert.equal(init.redirect, "error");
        return { ok: true, status: 200, url: expected, redirected: false, text: async () => html };
      },
    });
    assert.equal(response.category, category);
    assert.equal(response.source_url, expected);
    assert.equal(path.basename(cachePath(home, category)), category === "overall" ? "aihot-models-cache.json" : "aihot-models-cache-" + category + ".json");
  }
  assert.equal(categoryKey({ label: "coding" }), "overall");
  assert.equal(categorySourceUrl("unknown"), "https://aihot.news/leaderboard");
});

test("legacy cache serves only projected board fields and rejects an unexpected response source", async (t) => {
  const home = sandbox();
  t.after(() => cleanup(home));
  const html = boardHtml([rowHtml({ slug: "fixture-model", rank: "01", name: "Fixture Model", provider: "Fixture Lab" })]);
  const live = await fetchAihotModels({ home, nowMs: 1000, fetchImpl: async () => ({ ok: true, status: 200, text: async () => html }) });
  const legacy = JSON.parse(fs.readFileSync(cachePath(home), "utf8"));
  delete legacy.category;
  legacy.source_url = "https://example.invalid";
  legacy.unrelated_metadata = "synthetic-extra";
  legacy.items[0].extra = "synthetic-extra";
  fs.writeFileSync(cachePath(home), JSON.stringify(legacy));
  const cached = await fetchAihotModels({
    home, nowMs: 1001, fetchImpl: async () => assert.fail("legal old snapshot must remain usable"),
  });
  assert.deepEqual(cached, live);
  const oldBytes = fs.readFileSync(cachePath(home), "utf8");
  const stale = await fetchAihotModels({
    home, nowMs: 2000, force: true,
    fetchImpl: async () => ({
      ok: true, status: 200, redirected: true, url: "https://example.invalid",
      text: async () => assert.fail("unexpected response must not be consumed"),
    }),
  });
  assert.equal(stale.stale, true);
  assert.deepEqual(stale.items, live.items);
  assert.match(stale.error, /unexpected source/);
  assert.equal(fs.readFileSync(cachePath(home), "utf8"), oldBytes);

  const unsafeLeaf = cachePath(home, "reasoning");
  fs.mkdirSync(unsafeLeaf);
  const marker = path.join(unsafeLeaf, "keep.txt");
  fs.writeFileSync(marker, "fixture marker");
  const fresh = await fetchAihotModels({ home, category: "reasoning", fetchImpl: async () => ({ ok: true, status: 200, text: async () => html }) });
  assert.equal(fresh.items.length, 1, "a cache filesystem issue must not hide a live board");
  assert.equal(fs.readFileSync(marker, "utf8"), "fixture marker");
});

for (const kind of ["empty", "future-dated"]) {
  test(kind + " disk snapshot is not fresh data or a last-good fallback", async (t) => {
    const home = sandbox();
    t.after(() => cleanup(home));
    const file = cachePath(home);
    const nowMs = 20_000;
    const html = boardHtml([rowHtml({ slug: "fixture-model", rank: "01", name: "Fixture Model", provider: "Fixture Lab" })]);
    const good = async () => ({ ok: true, status: 200, text: async () => html });
    await fetchAihotModels({ home, nowMs, fetchImpl: good });
    const original = JSON.parse(fs.readFileSync(file, "utf8"));
    const bad = kind === "empty"
      ? { ...original, items: [], model_count: 0 }
      : { ...original, fetched_at_ms: nowMs + 1 };
    fs.writeFileSync(file, JSON.stringify(bad));
    let attempts = 0;
    const failed = await fetchAihotModels({
      home, nowMs,
      fetchImpl: async () => { attempts += 1; throw new Error("fixture offline"); },
    });
    assert.equal(attempts, 1, "invalid cache must not suppress the live read");
    assert.deepEqual(failed.items, [], "invalid cache is not a last-good board");
    assert.match(failed.error, /fixture offline/);
    const recovered = await fetchAihotModels({ home, nowMs, fetchImpl: good, force: true });
    assert.deepEqual(recovered.items, original.items);
    assert.equal(recovered.stale, false);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).fetched_at_ms, nowMs);
  });
}
