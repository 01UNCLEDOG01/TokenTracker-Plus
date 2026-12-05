"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const vm = require("node:vm");
const { createHmac, webcrypto } = require("node:crypto");
const { test } = require("node:test");
const { build } = require("esbuild");

const userId = "11111111-1111-4111-8111-111111111111";
const secret = "claims-merge-secret";

function createChain(table, state) {
  let mode = "select";
  let patch = null;
  const filters = {};
  const chain = {
    select() {
      if (mode === "update") {
        const current = state.row;
        const matches = current
          && (filters.claims_revision === undefined || Number(filters.claims_revision) === Number(current.claims_revision ?? 0))
          && (!filters.updated_at || filters.updated_at === current.updated_at)
          && (!filters.user_id || filters.user_id === userId);
        if (!matches) return Promise.resolve({ data: [], error: null });
        state.row = { ...current, ...patch };
        if (state.freezeUpdatedAt) state.row.updated_at = current.updated_at;
        return Promise.resolve({ data: [{ user_id: userId }], error: null });
      }
      return chain;
    },
    eq(key, value) { filters[key] = value; return chain; },
    is() { return chain; },
    update(next) { mode = "update"; patch = next; return chain; },
    insert(rows) {
      const row = Array.isArray(rows) ? rows[0] : rows;
      if (state.row) return Promise.resolve({ data: null, error: { code: "23505", message: "duplicate key" } });
      state.row = { ...row };
      state.writes.push({ table, row });
      return Promise.resolve({ data: [row], error: null });
    },
    async maybeSingle() {
      if (table === "tokentracker_user_settings") {
        if (state.beforeRead) await state.beforeRead();
        return {
          data: state.row
            ? { perks_claims: state.row.perks_claims, updated_at: state.row.updated_at, claims_revision: state.row.claims_revision ?? 0 }
            : null,
          error: null,
        };
      }
      return { data: null, error: null };
    },
    async upsert(row) {
      if (table === "tokentracker_user_settings") {
        state.row = { ...(state.row || {}), ...row };
      }
      state.writes.push({ table, row });
      return { error: null };
    },
  };
  return chain;
}

async function loadHandler(state) {
  const filename = path.resolve(__dirname, "../dashboard/edge-patches/tokentracker-public-visibility.ts");
  const out = await build({
    entryPoints: [filename], bundle: true, write: false, format: "cjs",
    platform: "node", target: "node20", logLevel: "silent",
    plugins: [{ name: "fixture-sdk", setup(builder) {
      builder.onResolve({ filter: /^npm:@insforge\/sdk/ }, () => ({ path: "sdk", namespace: "fixture" }));
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
        contents: "export function createClient(){return globalThis.__fixtureClient}",
        loader: "js",
      }));
    } }],
  });
  const module = { exports: {} };
  const env = { JWT_SECRET: secret, INSFORGE_BASE_URL: "https://backend.test", INSFORGE_SERVICE_ROLE_KEY: "svc", INSFORGE_ANON_KEY: "anon" };
  const client = { database: { from: (table) => createChain(table, state) } };
  vm.runInNewContext(out.outputFiles[0].text, {
    module, exports: module.exports, __fixtureClient: client,
    Deno: { env: { get: (name) => env[name] } },
    Request, Response, Headers, URL, TextEncoder, TextDecoder, crypto: webcrypto, atob,
    console: { log() {}, warn() {}, error() {} },
  });
  return module.exports.default;
}

function token() {
  const header = Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url");
  const claims = Buffer.from(JSON.stringify({ sub: userId, role: "authenticated", exp: Date.now() / 1000 + 300 })).toString("base64url");
  const data = header + "." + claims;
  return data + "." + createHmac("sha256", secret).update(data).digest("base64url");
}

function post(handler, claims) {
  return handler(new Request("https://backend.test/visibility", {
    method: "POST",
    headers: { Authorization: "Bearer " + token(), "Content-Type": "application/json" },
    body: JSON.stringify({ perks_claims: claims }),
  }));
}

test("an older client's provider-only write cannot erase offer-keyed claims", async () => {
  const state = {
    row: {
      updated_at: "2026-12-05T00:00:00.000Z",
      perks_claims: {
        schema: 3,
        providers: {
          "mobileclaw-daily": { daily: { last: "2026-12-05", count: 5, monthKey: "2026-12", monthCount: 5 } },
          mobileclaw: { daily: { last: "2026-12-04", count: 1 } },
        },
        backfill: { schema: 1, cards: { devin: "2026-11-01" } },
      },
    },
    writes: [],
  };
  const handler = await loadHandler(state);
  const response = await post(handler, {
    schema: 3,
    providers: { mobileclaw: { daily: { last: "2026-12-05", count: 2, monthKey: "2026-12", monthCount: 2 } } },
    backfill: { schema: 1, cards: { qwen_work: "2026-11-02" } },
  });
  assert.equal(response.status, 200);
  const blob = state.row.perks_claims;
  assert.equal(blob.providers["mobileclaw-daily"].daily.count, 5, "new offer claim survives");
  assert.equal(blob.providers.mobileclaw.daily.count, 2, "old client's claim is merged, not dropped");
  assert.equal(blob.backfill.cards.devin, "2026-11-01");
  assert.equal(blob.backfill.cards.qwen_work, "2026-11-02");
});

test("a single-device cancel survives the server's older claimed row", async () => {
  const state = {
    row: {
      updated_at: "2026-12-05T01:00:00.000Z",
      perks_claims: { schema: 3, providers: { a: { daily: { last: "2026-12-05", count: 2 } } } },
    },
    writes: [],
  };
  const handler = await loadHandler(state);
  const response = await post(handler, {
    schema: 3,
    providers: { a: { daily: { last: "2026-12-05", count: 2, cleared: "2026-12-05", updatedAt: "2026-12-05T02:00:00.000Z" } } },
  });
  assert.equal(response.status, 200);
  assert.equal(state.row.perks_claims.providers.a.daily.cleared, "2026-12-05");

  // A later re-claim on the same device carries a newer updatedAt and removes
  // the marker; the old cleared row must not force it back.
  const reclaim = await post(handler, {
    schema: 3,
    providers: { a: { daily: { last: "2026-12-05", count: 2, updatedAt: "2026-12-05T03:00:00.000Z" } } },
  });
  assert.equal(reclaim.status, 200);
  assert.equal(state.row.perks_claims.providers.a.daily.cleared, undefined);
});

test("backfill add -> sync -> cancel -> sync -> relogin stays cancelled", async () => {
  const { togglePerkBackfill, normalizePerkBackfill } = await import("../dashboard/src/lib/perks-claims.mjs");
  const providers = [{ id: "devin" }];
  const state = {
    row: { updated_at: "2026-12-05T01:00:00.000Z", perks_claims: { schema: 3, providers: {} } },
    writes: [],
  };
  const handler = await loadHandler(state);

  let local = togglePerkBackfill({ schema: 2, cards: {}, removed: {}, revisions: {} }, "devin", "2026-11-01", "2026-11-01T10:00:00.000Z");
  assert.equal((await post(handler, { schema: 3, providers: {}, backfill: local })).status, 200);
  let relogin = normalizePerkBackfill(state.row.perks_claims.backfill, providers);
  assert.equal(relogin.cards.devin, "2026-11-01", "backfill survives the first sync/relogin");

  local = togglePerkBackfill(relogin, "devin", "2026-12-05", "2026-12-05T02:00:00.000Z");
  assert.equal((await post(handler, { schema: 3, providers: {}, backfill: local })).status, 200);
  relogin = normalizePerkBackfill(state.row.perks_claims.backfill, providers);
  assert.equal(relogin.cards.devin, undefined, "cancel survives sync/relogin");
  assert.equal(relogin.removed.devin, "2026-12-05T02:00:00.000Z");

  // Old client still has the card in its v1 map; the tombstone is newer.
  const oldClient = await post(handler, {
    schema: 3,
    providers: {},
    backfill: { schema: 1, cards: { devin: "2026-11-01" } },
  });
  assert.equal(oldClient.status, 200);
  relogin = normalizePerkBackfill(state.row.perks_claims.backfill, providers);
  assert.equal(relogin.cards.devin, undefined, "an old cached card cannot resurrect the backfill");

  // Re-add after the delete: the claim date may be the original November date,
  // but the revision must stay the real re-add time so a duplicated old submit
  // cannot win.
  local = togglePerkBackfill(relogin, "devin", "2026-11-01", "2026-12-05T03:00:00.000Z");
  assert.equal((await post(handler, { schema: 3, providers: {}, backfill: local })).status, 200);
  relogin = normalizePerkBackfill(state.row.perks_claims.backfill, providers);
  assert.equal(relogin.cards.devin, "2026-11-01");
  assert.equal(relogin.removed.devin, undefined);
  assert.equal(relogin.revisions.devin, "2026-12-05T03:00:00.000Z", "revision keeps the re-add time, not the claim date");

  const duplicateOld = await post(handler, {
    schema: 3,
    providers: {},
    backfill: { schema: 1, cards: { devin: "2026-11-01" } },
  });
  assert.equal(duplicateOld.status, 200);
  relogin = normalizePerkBackfill(state.row.perks_claims.backfill, providers);
  assert.equal(relogin.cards.devin, "2026-11-01", "old duplicate submit does not delete the newer re-add");
  assert.equal(relogin.revisions.devin, "2026-12-05T03:00:00.000Z");
});

test("two devices writing different claims from the same version both survive", async () => {
  const state = {
    row: {
      updated_at: "2026-12-05T00:00:00.000Z",
      claims_revision: 0,
      perks_claims: { schema: 3, providers: { base: { daily: { last: "2026-12-04", count: 1 } } } },
    },
    // Both writes keep the same updated_at; only claims_revision distinguishes
    // them, proving the same-millisecond case is handled.
    freezeUpdatedAt: true,
    writes: [],
  };
  let reads = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  state.beforeRead = async () => {
    reads += 1;
    if (reads <= 2) {
      if (reads === 2) release();
      await gate;
    }
  };
  const handler = await loadHandler(state);
  const [a, b] = await Promise.all([
    post(handler, { schema: 3, providers: { deviceA: { daily: { last: "2026-12-05", count: 1 } } } }),
    post(handler, { schema: 3, providers: { deviceB: { monthly: { last: "2026-12-05", count: 1 } } } }),
  ]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  const providers = state.row.perks_claims.providers;
  assert.equal(providers.base.daily.count, 1, "base row survives");
  assert.equal(providers.deviceA.daily.count, 1, "device A's claim survives");
  assert.equal(providers.deviceB.monthly.count, 1, "device B's claim is not overwritten");
  assert.equal(reads >= 3, true, "the losing writer must retry after a CAS miss");
});
test("invalid claims are rejected without clearing the stored ledger", async () => {
  const state = {
    row: { updated_at: "2026-12-05T00:00:00.000Z", perks_claims: { schema: 3, providers: { keep: { daily: { last: "2026-12-05", count: 1 } } } } },
    writes: [],
  };
  const handler = await loadHandler(state);
  for (const payload of [
    [],
    { schema: 2, providers: {} },
    { schema: 3, providers: [] },
  ]) {
    const response = await post(handler, payload);
    assert.equal(response.status, 400);
  }
  const huge = { schema: 3, providers: { huge: { daily: { last: "2026-12-05", count: 1, blob: "x".repeat(210_000) } } } };
  const tooLarge = await post(handler, huge);
  assert.equal(tooLarge.status, 413);
  assert.equal(state.row.perks_claims.providers.keep.daily.count, 1, "rejected writes leave the ledger untouched");
});

test("an explicit null still clears the ledger", async () => {
  const state = {
    row: { updated_at: "2026-12-05T00:00:00.000Z", perks_claims: { schema: 3, providers: { keep: { daily: { last: "2026-12-05", count: 1 } } } } },
    writes: [],
  };
  const handler = await loadHandler(state);
  const response = await post(handler, null);
  assert.equal(response.status, 200);
  assert.equal(state.row.perks_claims, null);
});
test("two devices creating the first settings row both survive an insert conflict", async () => {
  const state = { row: null, writes: [] };
  let reads = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  state.beforeRead = async () => {
    reads += 1;
    if (reads <= 2) {
      if (reads === 2) release();
      await gate;
    }
  };
  const handler = await loadHandler(state);
  const [a, b] = await Promise.all([
    post(handler, { schema: 3, providers: { first: { daily: { last: "2026-12-05", count: 1 } } } }),
    post(handler, { schema: 3, providers: { second: { once: { last: "2026-12-05", count: 1 } } } }),
  ]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(state.row.perks_claims.providers.first.daily.count, 1);
  assert.equal(state.row.perks_claims.providers.second.once.count, 1);
  assert.equal(Number(state.row.claims_revision) >= 1, true);
  assert.equal(reads >= 3, true, "the losing insert must re-read and CAS");
});
test("the first claim on a missing settings row lands revision 1 (not 2)", async () => {
  const state = { row: null, writes: [] };
  const handler = await loadHandler(state);
  const response = await post(handler, {
    schema: 3,
    providers: { "mobileclaw-daily": { daily: { last: "2026-12-05", count: 1 } } },
  });
  assert.equal(response.status, 200);
  assert.equal(Number(state.row.claims_revision), 1);
  assert.equal(state.row.perks_claims.providers["mobileclaw-daily"].daily.count, 1);
});

test("the first claim on an existing revision-0 settings row lands revision 1", async () => {
  const state = {
    row: { updated_at: "2026-12-05T00:00:00.000Z", claims_revision: 0, perks_claims: { schema: 3, providers: {} } },
    writes: [],
  };
  const handler = await loadHandler(state);
  const response = await post(handler, {
    schema: 3,
    providers: { "mobileclaw-daily": { daily: { last: "2026-12-05", count: 1 } } },
  });
  assert.equal(response.status, 200);
  assert.equal(Number(state.row.claims_revision), 1);
});
