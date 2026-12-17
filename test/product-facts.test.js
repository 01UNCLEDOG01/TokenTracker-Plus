"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const {
  parseExportedJsonArray,
  readBadgeCatalogEntries,
  readBadgeIds,
  readTitleEntries,
  readTitleIds,
  readLimitProviderIds,
  readSupportedToolIds,
  readPerksData,
  readHeatmapQuantiles,
  collectProductFacts,
} = require("../scripts/lib/product-facts.cjs");
const { parseCsv, readCopyRegistry } = require("../scripts/lib/copy-csv.cjs");

test("collectProductFacts extracts consistent non-empty product counts from code truth", () => {
  const facts = collectProductFacts(ROOT);
  assert.equal(facts.badgeCount, facts.badgeIds.length);
  assert.equal(facts.titleCount, facts.titleIds.length);
  assert.equal(facts.limitCount, facts.limitIds.length);
  assert.equal(facts.toolCount, facts.toolIds.length);
  assert.equal(facts.perkCount, facts.perkProviders.length);

  assert.equal(facts.badgeCount, 74);
  assert.equal(facts.titleCount, 20);
  assert.equal(facts.limitCount, 37);
  assert.equal(facts.toolCount, 60);
  assert.equal(facts.perkCount, 95);
  assert.deepEqual(facts.quantiles, ["P30", "P55", "P75", "P88", "P95", "P98.5"]);
});

test("badge catalog entries, title entries, and perks categories agree across readers", () => {
  const catalogEntries = readBadgeCatalogEntries(ROOT);
  assert.deepEqual(catalogEntries.map((e) => e.id), readBadgeIds(ROOT));
  assert.ok(catalogEntries.every((e) => typeof e.art === "string" && e.art.includes("/achievements/")));

  const titleEntries = readTitleEntries(ROOT);
  assert.deepEqual(titleEntries.map((e) => e.id), readTitleIds(ROOT));
  assert.ok(titleEntries.every((e) => Number.isFinite(e.difficulty) && (e.name || e.shortName)));

  const perks = readPerksData(ROOT);
  assert.ok(perks.categories.length > 0);
  assert.equal(perks.providers.length, 95);
  assert.equal(readLimitProviderIds(ROOT).length, 37);
  assert.equal(readSupportedToolIds(ROOT).length, 60);
  assert.equal(readHeatmapQuantiles(ROOT).length, 6);
});

test("parseExportedJsonArray handles brackets inside strings cleanly", () => {
  const src = `export const DEMO = [{"text":"keep [brackets] and \\"] quotes"}, {"ok":true}];`;
  const parsed = parseExportedJsonArray(src, "DEMO", "fixture.js");
  assert.deepEqual(parsed, [
    { text: 'keep [brackets] and "] quotes' },
    { ok: true },
  ]);
});

test("shared copy-csv parser reads copy.csv without empty keys", () => {
  const copyPath = path.join(ROOT, "dashboard", "src", "content", "copy.csv");
  const records = readCopyRegistry(copyPath);
  assert.ok(records.length > 100);
  assert.ok(records.every((r) => r.key && typeof r.text === "string"));
  assert.deepEqual(parseCsv("a,\"b,c\"\n1,\"2\"\"3\"\n"), [["a", "b,c"], ["1", '2"3']]);
});
