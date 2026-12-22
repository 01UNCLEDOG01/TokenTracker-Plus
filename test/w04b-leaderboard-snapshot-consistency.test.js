"use strict";

/**
 * W04-B: leaderboard snapshot consistency regression suite.
 * Covers:
 *   - immutable `snapshot_id` stamped by `leaderboard_publish_snapshot_generation`;
 *   - `period='total'` clears stale prior windows inside the same transaction;
 *   - consecutive reads from `leaderboard_public_page` always bind to one
 *     authoritative `snapshot_id` (accounts + devices + generated_at);
 *   - source normalization (`trae-cn`, `trae_cn`, `TRAE-CN`, `openai` -> gpt);
 *   - `prependMeRowToPage` retains all 21 provider columns (including fork cols);
 *   - local-api `leaderboardProviderColumn` covers all fork columns.
 */

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { test, before, after } = require("node:test");
const { PGlite } = require("@electric-sql/pglite");
const { buildSupabaseMigrationSql } = require("../scripts/supabase/build-migrations.cjs");
const { leaderboardProviderColumn } = require("../src/lib/local-api/helpers");

let db;

before(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (id uuid PRIMARY KEY);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    GRANT USAGE ON SCHEMA auth TO service_role;
    GRANT SELECT(id) ON auth.users TO service_role;
  `);
  await db.exec(buildSupabaseMigrationSql());
});

after(async () => {
  await db?.close();
});

async function seedPublicUser() {
  const userId = randomUUID();
  await db.query("INSERT INTO auth.users(id) VALUES($1)", [userId]);
  await db.query(
    "INSERT INTO public.tokentracker_user_settings(user_id, leaderboard_public, leaderboard_anonymous, display_name) VALUES($1, true, false, 'TestUser')",
    [userId],
  );
  return userId;
}

test("W04-B: publish clears stale total windows and binds accounts + devices to one snapshot_id", async () => {
  const userId = await seedPublicUser();
  const deviceId = randomUUID();
  await db.query(
    "INSERT INTO public.tokentracker_devices(id, user_id, device_name, platform, machine_id) VALUES($1, $2, 'Win', 'win32', $3)",
    [deviceId, userId, `m-${randomUUID()}`],
  );

  // Seed a stale legacy total window with different from_day that caused flicker.
  await db.query(
    `INSERT INTO public.tokentracker_leaderboard_snapshots(
      period, from_day, to_day, user_id, device_id, device_label, rank, display_name,
      total_tokens, estimated_cost_usd, trae_cn_tokens, other_tokens, is_public, generated_at
    ) VALUES ('total', '2026-12-01', '2026-12-21', $1, '', '', 1, 'TestUser', 3405088, 10.79, 0, 3405088, true, '2026-12-21T15:23:01Z')`,
    [userId],
  );

  const tok = (await db.query("SELECT public.leaderboard_read_version_token(true) AS t")).rows[0].t;
  const genId = randomUUID();
  const genAt = "2026-12-21T15:23:04.511Z";

  await db.query(
    `INSERT INTO public.tokentracker_leaderboard_snapshot_staging(
      generation_id, is_device_row, period, from_day, to_day, user_id, device_id, device_label,
      rank, display_name, total_tokens, estimated_cost_usd, trae_cn_tokens, other_tokens, is_public, generated_at
    ) VALUES
      ($1, false, 'total', '1970-01-01', '2026-12-21', $2, '', '', 1, 'TestUser', 3405088, 10.79, 3405088, 0, true, $3),
      ($1, true,  'total', '1970-01-01', '2026-12-21', $2, $4, 'Win', 1, 'TestUser · Win', 3405088, 10.79, 3405088, 0, true, $3)`,
    [genId, userId, genAt, deviceId],
  );

  const pub = (await db.query(
    "SELECT public.leaderboard_publish_snapshot_generation($1, 'total', '1970-01-01'::date, '2026-12-21'::date, $2::timestamptz, 1, 1, $3, $4, ARRAY[]::uuid[]) AS r",
    [genId, genAt, tok.epoch, tok.read_seq],
  )).rows[0].r;
  assert.equal(pub.published, true);
  assert.equal(pub.snapshot_id, genId);

  // Stale 2026-12-01 total window must be completely removed.
  const windows = (await db.query(
    "SELECT DISTINCT from_day::text AS from_day, to_day::text AS to_day, snapshot_id::text AS snapshot_id FROM public.tokentracker_leaderboard_snapshots WHERE period = 'total'",
  )).rows;
  assert.equal(windows.length, 1);
  assert.equal(windows[0].from_day, "1970-01-01");
  assert.equal(windows[0].snapshot_id, genId);

  // Consecutive reads return identical snapshot_id, trae_cn_tokens and other_tokens.
  for (let i = 0; i < 5; i += 1) {
    const page = (await db.query(
      "SELECT public.leaderboard_public_page('total', '1970-01-01'::date, '2026-12-21'::date, 20, 0, ARRAY[]::uuid[], NULL) AS p",
    )).rows[0].p;
    assert.equal(page.snapshot_id, genId);
    assert.equal(page.entries.length, 1);
    assert.equal(Number(page.entries[0].trae_cn_tokens), 3405088);
    assert.equal(Number(page.entries[0].other_tokens), 0);
    assert.equal(page.entries[0].snapshot_id, genId);
    assert.equal(page.entries[0].devices.length, 1);
    assert.equal(page.entries[0].devices[0].snapshot_id, genId);
    assert.equal(Number(page.entries[0].devices[0].trae_cn_tokens), 3405088);
  }
});

test("W04-B: stale generation is rejected without touching the live snapshot", async () => {
  const tok = (await db.query("SELECT public.leaderboard_read_version_token(true) AS t")).rows[0].t;
  const staleGenId = randomUUID();
  const staleAt = "2026-12-21T15:20:00Z";
  const pub = (await db.query(
    "SELECT public.leaderboard_publish_snapshot_generation($1, 'total', '1970-01-01'::date, '2026-12-21'::date, $2::timestamptz, 0, 0, $3, $4, ARRAY[]::uuid[]) AS r",
    [staleGenId, staleAt, tok.epoch, tok.read_seq],
  )).rows[0].r;
  assert.equal(pub.published, false);
  assert.equal(pub.reason, "stale_generation");

  const count = Number((await db.query(
    "SELECT COUNT(*) AS c FROM public.tokentracker_leaderboard_snapshots WHERE period = 'total'",
  )).rows[0].c);
  assert.equal(count, 2, "live snapshot (1 account + 1 device) must survive rejected stale publish");
});

test("W04-B: SQL pricing_tier normalizes underscores for TRAE CN deepseek_v4_pro", async () => {
  // Saturday Beijing time (2026-12-19T02:00:00Z = Saturday 10:00 BJT -> off_peak)
  const r1 = (await db.query(
    "SELECT public.leaderboard_pricing_tier('deepseek_v4_pro', '2026-12-19T02:00:00Z'::timestamptz) AS lb, public.account_pricing_tier('deepseek_v4_pro', '2026-12-19T02:00:00Z'::timestamptz) AS acct",
  )).rows[0];
  assert.equal(r1.lb, "off_peak");
  assert.equal(r1.acct, "off_peak");
  // Weekday peak (Monday 2026-12-21T02:00:00Z = 10:00 BJT -> peak)
  const r2 = (await db.query(
    "SELECT public.leaderboard_pricing_tier('deepseek_v4_pro', '2026-12-21T02:00:00Z'::timestamptz) AS lb",
  )).rows[0];
  assert.equal(r2.lb, "peak");
});

test("W04-B: local-api provider column maps all fork sources and openai -> gpt_tokens", () => {
  assert.equal(leaderboardProviderColumn("trae-cn"), "trae_cn_tokens");
  assert.equal(leaderboardProviderColumn("trae_cn"), "trae_cn_tokens");
  assert.equal(leaderboardProviderColumn(" TRAE-CN "), "trae_cn_tokens");
  assert.equal(leaderboardProviderColumn("openai"), "gpt_tokens");
  assert.equal(leaderboardProviderColumn("zcode"), "zcode_tokens");
  assert.equal(leaderboardProviderColumn("antigravity"), "antigravity_tokens");
  assert.equal(leaderboardProviderColumn("qoder-cn"), "qoder_cn_tokens");
  assert.equal(leaderboardProviderColumn("workbuddy-ai"), "workbuddy_ai_tokens");
  assert.equal(leaderboardProviderColumn("agent2api"), "agent2api_tokens");
  assert.equal(leaderboardProviderColumn("codearts"), "codearts_tokens");
  assert.equal(leaderboardProviderColumn("dsh"), "dsh_tokens");
});

test("W04-B: prependMeRowToPage preserves all fork columns including trae_cn_tokens", async () => {
  const { prependMeRowToPage, LEADERBOARD_TOKEN_COLUMN_KEYS } = await import("../dashboard/src/lib/leaderboard-ui.js");
  const columnsSrc = fs.readFileSync(
    path.join(__dirname, "..", "dashboard/src/lib/leaderboard-columns.js"),
    "utf8",
  );
  const blockMatch = columnsSrc.match(/export const LEADERBOARD_TOKEN_COLUMNS\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(blockMatch, "LEADERBOARD_TOKEN_COLUMNS definition not found");
  const columnKeys = Array.from(blockMatch[1].matchAll(/key:\s*"([^"]+)"/g), (m) => m[1]);
  assert.deepEqual(
    LEADERBOARD_TOKEN_COLUMN_KEYS,
    columnKeys,
    "LEADERBOARD_TOKEN_COLUMN_KEYS in leaderboard-ui.js must match leaderboard-columns.js",
  );
  const me = { rank: 42, user_id: "u-me", total_tokens: "3405088" };
  for (const key of columnKeys) {
    me[key] = key === "trae_cn_tokens" ? "3405088" : "123";
  }
  const out = prependMeRowToPage({ entries: [], me, meLabel: "Me" });
  assert.equal(out.length, 1);
  assert.equal(out[0].trae_cn_tokens, "3405088");
  for (const key of columnKeys) {
    assert.equal(out[0][key], me[key], `missing pinned column ${key}`);
  }
});

test("W04-B: refresh and reader edge functions contain snapshot_id and source normalization", () => {
  const refresh = fs.readFileSync(path.join(__dirname, "..", "dashboard/edge-patches/tokentracker-leaderboard-refresh.ts"), "utf8");
  const reader = fs.readFileSync(path.join(__dirname, "..", "dashboard/edge-patches/tokentracker-leaderboard.ts"), "utf8");
  const genRefresh = fs.readFileSync(path.join(__dirname, "..", "supabase/functions/tokentracker-leaderboard-refresh/index.ts"), "utf8");
  assert.match(refresh, /function normalizeLeaderboardSource/);
  assert.match(refresh, /openai:\s*"gpt_tokens"/);
  assert.match(genRefresh, /function normalizeLeaderboardSource/);
  assert.match(reader, /tokentracker_leaderboard_publish_watermarks/);
  assert.match(reader, /snapshot_id:\s*pageSnapshotId/);
});

test("W04-B: multi-page pagination & me pinning stay bound to one snapshot_id with all 21 columns", async () => {
  const { prependMeRowToPage, LEADERBOARD_TOKEN_COLUMN_KEYS } = await import("../dashboard/src/lib/leaderboard-ui.js");
  const u1 = await seedPublicUser();
  const u2 = await seedPublicUser();
  const u3 = await seedPublicUser();
  const tok = (await db.query("SELECT public.leaderboard_read_version_token(true) AS t")).rows[0].t;
  const genId = randomUUID();
  const genAt = "2026-12-21T16:00:00Z";
  await db.query(
    `INSERT INTO public.tokentracker_leaderboard_snapshot_staging(
      generation_id, is_device_row, period, from_day, to_day, user_id, device_id, device_label,
      rank, display_name, total_tokens, estimated_cost_usd, gpt_tokens, trae_cn_tokens, other_tokens, is_public, generated_at
    ) VALUES
      ($1, false, 'total', '1970-01-01', '2026-12-21', $2, '', '', 1, 'U1', 9000, 9, 9000, 0, 0, true, $5),
      ($1, false, 'total', '1970-01-01', '2026-12-21', $3, '', '', 2, 'U2', 5000, 5, 0, 5000, 0, true, $5),
      ($1, false, 'total', '1970-01-01', '2026-12-21', $4, '', '', 3, 'U3', 2000, 2, 1000, 1000, 0, true, $5)`,
    [genId, u1, u2, u3, genAt],
  );
  const pub = (await db.query(
    "SELECT public.leaderboard_publish_snapshot_generation($1, 'total', '1970-01-01'::date, '2026-12-21'::date, $2::timestamptz, 3, 0, $3, $4, ARRAY[]::uuid[]) AS r",
    [genId, genAt, tok.epoch, tok.read_seq],
  )).rows[0].r;
  assert.equal(pub.published, true);

  const page1 = (await db.query(
    "SELECT public.leaderboard_public_page('total', '1970-01-01'::date, '2026-12-21'::date, 2, 0, ARRAY[]::uuid[], NULL) AS p",
  )).rows[0].p;
  const page2 = (await db.query(
    "SELECT public.leaderboard_public_page('total', '1970-01-01'::date, '2026-12-21'::date, 2, 2, ARRAY[]::uuid[], NULL) AS p",
  )).rows[0].p;
  assert.equal(page1.snapshot_id, genId);
  assert.equal(page2.snapshot_id, genId);
  assert.equal(page1.entries.length, 2);
  assert.equal(page2.entries.length, 1);

  const meRow = { rank: 3, user_id: u3, total_tokens: "2000", gpt_tokens: "1000", trae_cn_tokens: "1000", other_tokens: "0" };
  const pinned = prependMeRowToPage({ entries: page1.entries, me: meRow, meLabel: "Me" });
  assert.equal(pinned.length, 3);
  assert.equal(pinned[0].is_me, true);
  assert.equal(pinned[0].trae_cn_tokens, "1000");
  assert.equal(pinned[0].gpt_tokens, "1000");
  for (const key of LEADERBOARD_TOKEN_COLUMN_KEYS) {
    assert.ok(Object.prototype.hasOwnProperty.call(pinned[0], key), `pinned me row missing ${key}`);
  }
});
