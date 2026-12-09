"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const ROOT = path.resolve(__dirname, "..");

function installStorage() {
  const map = new Map();
  const storage = {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    clear: () => map.clear(),
    key: (i) => Array.from(map.keys())[i] ?? null,
    get length() { return map.size; },
  };
  globalThis.window = { localStorage: storage };
  return storage;
}

test("claims and backfill are namespaced per account; legacy data stays anonymous", async () => {
  installStorage();
  const album = await import(pathToFileURL(path.join(ROOT, "dashboard", "src", "pages", "perks", "album-data.js")).href);
  const { PERKS_CLAIMS_KEY, PERKS_BACKFILL_KEY } = await import(pathToFileURL(path.join(ROOT, "dashboard", "src", "lib", "perks-claims.mjs")).href);

  album.writePerksClaims({ mobileclaw: { daily: { last: "2026-12-05", count: 1 } }, "qoder-cn-new-gift": { once: { last: "2026-12-05", count: 1 } } }, "user-a");
  album.writePerksClaims({ qwen_work: { daily: { last: "2026-12-05", count: 2 } } }, "user-b");
  assert.equal(album.readPerksClaims("user-a").mobileclaw.daily.count, 1);
  assert.equal(album.readPerksClaims("user-a").qoder_cn_gift.once.count, 1);
  assert.equal(album.readPerksClaims("user-b").qwen_work.daily.count, 2);
  assert.equal(album.readPerksClaims("user-c"), null, "an unknown account must not inherit A or B");
  assert.equal(album.readPerksClaims(null), null, "no anonymous record yet");

  album.writePerkBackfill({ schema: 2, cards: { devin: "2026-11-01" }, removed: {}, revisions: { devin: "2026-11-01T00:00:00.000Z" } }, "user-a");
  assert.equal(album.readPerkBackfill("user-a").cards.devin, "2026-11-01");
  assert.equal(album.readPerkBackfill("user-b"), null);

  // Legacy global data is visible only to the anonymous scope, migrated there,
  // and never deleted or adopted by a signed-in account.
  window.localStorage.setItem(PERKS_CLAIMS_KEY, JSON.stringify({ schema: 3, providers: { devin: { once: { last: "2026-10-01", count: 1 } } } }));
  window.localStorage.setItem(PERKS_BACKFILL_KEY, JSON.stringify({ schema: 1, cards: { legacy: "2026-10-01" } }));
  assert.equal(album.readPerksClaims("user-c"), null);
  assert.equal(album.readPerksClaims(null).devin.once.count, 1);
  assert.equal(album.readPerkBackfill("user-c"), null);
  assert.equal(album.readPerkBackfill(null).cards.legacy, "2026-10-01");
  assert.ok(window.localStorage.getItem(PERKS_CLAIMS_KEY), "legacy key is not deleted");
  assert.ok(window.localStorage.getItem(PERKS_BACKFILL_KEY), "legacy backfill key is not deleted");
});