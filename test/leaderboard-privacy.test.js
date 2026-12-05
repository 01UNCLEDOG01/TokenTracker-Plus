"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const { PGlite } = require("@electric-sql/pglite");

const ROOT = path.resolve(__dirname, "..");
const MIGRATION = path.join(ROOT, "migrations", "20261205120000_leaderboard-public-privacy-gate.sql");
const PERIOD = "week";
const FROM = "2026-12-01";
const TO = "2026-12-07";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";
const D = "44444444-4444-4444-8444-444444444444";
const DEV_A1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const DEV_A2 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";

async function createFixture() {
  const db = new PGlite();
  await db.exec(`
    CREATE TABLE auth_users (id uuid PRIMARY KEY, email text);
    CREATE TABLE public.tokentracker_user_settings (
      user_id uuid PRIMARY KEY,
      leaderboard_public boolean NOT NULL DEFAULT true,
      leaderboard_anonymous boolean NOT NULL DEFAULT false,
      github_url text,
      show_github_url boolean NOT NULL DEFAULT false
    );
    CREATE TABLE public.tokentracker_user_profiles (
      user_id uuid PRIMARY KEY,
      display_name text,
      avatar_url text
    );
    CREATE TABLE public.tokentracker_leaderboard_snapshots (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      period text NOT NULL,
      from_day date NOT NULL,
      to_day date NOT NULL,
      user_id uuid NOT NULL,
      device_id text NOT NULL DEFAULT '',
      rank integer,
      display_name text,
      avatar_url text,
      github_url text,
      total_tokens bigint,
      estimated_cost_usd numeric,
      input_tokens bigint,
      output_tokens bigint,
      cached_input_tokens bigint,
      conversation_count bigint,
      gpt_tokens bigint,
      claude_tokens bigint,
      gemini_tokens bigint,
      cursor_tokens bigint,
      opencode_tokens bigint,
      openclaw_tokens bigint,
      hermes_tokens bigint,
      kiro_tokens bigint,
      copilot_tokens bigint,
      kimi_tokens bigint,
      zcode_tokens bigint,
      dsh_tokens bigint,
      trae_cn_tokens bigint,
      workbuddy_tokens bigint,
      workbuddy_ai_tokens bigint,
      antigravity_tokens bigint,
      qoder_tokens bigint,
      qoder_cn_tokens bigint,
      codearts_tokens bigint,
      agent2api_tokens bigint,
      other_tokens bigint,
      generated_at timestamptz NOT NULL DEFAULT now()
    );
  `);
  await db.exec("CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE project_admin;");
  // The migration's role grants are meaningless in PGlite; keep the function.
  const sql = fs.readFileSync(MIGRATION, "utf8")
    .replace(/REVOKE ALL ON FUNCTION[\s\S]*?;/g, "")
    .replace(/GRANT EXECUTE ON FUNCTION[\s\S]*?;/g, "");
  await db.exec(sql);
  return db;
}

async function seed(db) {
  await db.query(
    "INSERT INTO public.tokentracker_user_settings (user_id, leaderboard_public, leaderboard_anonymous, github_url, show_github_url) VALUES ($1,$2,$3,$4,$5),($6,$7,$8,$9,$10),($11,$12,$13,$14,$15),($16,$17,$18,$19,$20)",
    [
      A, true, false, "https://github.com/a-public", true,
      B, false, false, "https://github.com/b-private", true,
      C, true, true, "https://github.com/c-anon", true,
      D, true, false, null, false,
    ],
  );
  await db.query(
    "INSERT INTO public.tokentracker_user_profiles (user_id, display_name, avatar_url) VALUES ($1,$2,$3),($4,$5,$6),($7,$8,$9),($10,$11,$12)",
    [
      A, "Alice", "https://example.com/a.png",
      B, "Bob", "https://example.com/b.png",
      C, "Carol", "https://example.com/c.png",
      D, "Dave", null,
    ],
  );
  const snapshots = [
    // A owns two devices: two rows, one user. Stale is_public is deliberately
    // true everywhere so the test proves the LIVE settings flag is the gate.
    [A, DEV_A1, 1, "Alice · Laptop", 900, true],
    [A, DEV_A2, 2, "Alice · Desktop", 800, true],
    [C, "", 3, "Carol", 700, true],
    [B, "", 4, "Bob", 600, true],
    [D, "", 5, "Dave", 500, true],
  ];
  for (const [userId, deviceId, rank, name, tokens, isPublic] of snapshots) {
    await db.query(
      "INSERT INTO public.tokentracker_leaderboard_snapshots (period, from_day, to_day, user_id, device_id, rank, display_name, total_tokens, is_public) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [PERIOD, FROM, TO, userId, deviceId, rank, name, tokens, isPublic],
    );
  }
}

async function page(db, { limit = 20, offset = 0, blocked = [], focus = null } = {}) {
  const res = await db.query(
    "SELECT public.leaderboard_public_page($1::text,$2::date,$3::date,$4::int,$5::int,$6::uuid[],$7::uuid) AS result",
    [PERIOD, FROM, TO, limit, offset, blocked, focus],
  );
  return res.rows[0].result;
}

test("public page hides private users before paging/counting and keeps ranks contiguous", async () => {
  const db = await createFixture();
  try {
    await seed(db);
    const first = await page(db, { limit: 2, offset: 0 });
    assert.deepEqual(first.entries.map((row) => row.user_id), [A, A]);
    assert.deepEqual(first.entries.map((row) => row.rank), [1, 2]);
    assert.equal(first.total_entries, 4); // Alice x2 + Carol + Dave; Bob is not counted
    assert.equal(first.unique_user_count, 3); // Alice + Carol + Dave, not 4 rows
    assert.equal(first.active_device_count, 4); // Alice x2 + Carol + Dave
    assert.equal(first.focus_rank ?? null, null);

    const second = await page(db, { limit: 2, offset: 2 });
    assert.equal(second.entries.length, 2, "last page must not be empty or padded by a hidden row");
    assert.equal(second.entries[0].user_id, null, "anonymous rows do not expose a stable id");
    assert.equal(second.entries[0].display_name, "Anonymous");
    assert.equal(second.entries[0].rank, 3);
    assert.equal(second.entries[0].is_anonymous, true);
    assert.equal(second.entries[0].avatar_url, null);
    assert.equal(second.entries[0].github_url, null);
    assert.equal(second.entries[0].device_id, "");
    assert.equal(second.entries[1].user_id, "44444444-4444-4444-8444-444444444444");
    assert.equal(second.entries[1].rank, 4);
    assert.equal(second.total_entries, 4);

    // Explicit allow-list: no snapshot PK, raw window columns, live_* helpers,
    // models, or any future internal column may reach the API.
    const allowed = new Set([
      "user_id", "device_id", "display_name", "avatar_url", "github_url", "rank",
      "total_tokens", "estimated_cost_usd", "input_tokens", "output_tokens",
"conversation_count", "gpt_tokens", "claude_tokens",
      "gemini_tokens", "cursor_tokens", "opencode_tokens", "openclaw_tokens",
      "hermes_tokens", "kiro_tokens", "copilot_tokens", "kimi_tokens", "zcode_tokens",
      "dsh_tokens", "trae_cn_tokens", "workbuddy_tokens", "workbuddy_ai_tokens",
      "antigravity_tokens", "qoder_tokens", "qoder_cn_tokens", "codearts_tokens",
      "agent2api_tokens", "other_tokens", "generated_at", "is_anonymous",
    ]);
    for (const row of [...first.entries, ...second.entries]) {
      for (const key of Object.keys(row)) {
        assert.equal(allowed.has(key), true, `unexpected field leaked from RPC: ${key}`);
      }
    }
    for (const forbidden of ["id", "period", "from_day", "to_day", "live_anonymous", "live_avatar_url", "live_github_url", "public_rank", "models", "is_public"]) {
      assert.equal(Object.hasOwn(second.entries[0], forbidden), false, `anonymous row must not carry ${forbidden}`);
    }
  } finally {
    await db.close();
  }
});

test("a stale snapshot cannot keep a user public after the consent flag flips", async () => {
  const db = await createFixture();
  try {
    await seed(db);
    // Bob's snapshot still says is_public=true; his live settings say false.
    const res = await page(db, { limit: 20, offset: 0 });
    assert.equal(res.entries.some((row) => row.display_name === "Bob"), false);
    assert.equal(res.entries.some((row) => row.user_id === B), false);
    const bobRank = await page(db, { focus: B });
    assert.equal(bobRank.focus_rank ?? null, null);
  } finally {
    await db.close();
  }
});

test("ban list is applied before pagination and rank numbering", async () => {
  const db = await createFixture();
  try {
    await seed(db);
    const res = await page(db, { limit: 20, offset: 0, blocked: [A] });
    assert.equal(res.total_entries, 2);
    assert.deepEqual(res.entries.map((row) => row.rank), [1, 2]);
    assert.equal(res.entries[0].user_id, null); // Carol anonymous
    assert.equal(res.entries[1].user_id, D);
    assert.equal(res.entries[1].rank, 2);
    const focus = await page(db, { focus: D, blocked: [A] });
    assert.equal(focus.focus_rank, 2);
  } finally {
    await db.close();
  }
});

test("a public viewer's focus rank matches the visible board", async () => {
  const db = await createFixture();
  try {
    await seed(db);
    assert.equal((await page(db, { focus: A })).focus_rank, 1);
    assert.equal((await page(db, { focus: C })).focus_rank, 3);
  } finally {
    await db.close();
  }
});

test("reader, profile, badge, embed and self-host writer all use live consent", () => {
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
  const reader = read("dashboard/edge-patches/tokentracker-leaderboard.ts");
  assert.match(reader, /rpc\("leaderboard_public_page"/);
  assert.match(reader, /redactAnonymousRow/);
  assert.doesNotMatch(reader, /from\("tokentracker_leaderboard_snapshots"\)[\s\S]{0,200}?select\("\*", \{ count: "exact" \}\)/);

  const profile = read("dashboard/edge-patches/tokentracker-leaderboard-profile.ts");
  assert.match(profile, /settings\.leaderboard_public !== true/);
  assert.doesNotMatch(profile, /already appears in the public snapshot table/);
  assert.match(profile, /anonymousViewer \? \[\] : heatmap/);
  assert.match(profile, /user_id: anonymousViewer \? null : userId/);

  for (const rel of ["dashboard/edge-patches/tokentracker-badge-svg.ts", "dashboard/edge-patches/tokentracker-embed-svg.ts"]) {
    const src = read(rel);
    assert.match(src, /leaderboard_public, leaderboard_anonymous/);
    assert.match(src, /privacy\?\.leaderboard_public !== true/);
  }

  const selfHost = read("scripts/self-host/local-backend.cjs");
  assert.match(selfHost, /COALESCE\(us\.leaderboard_public, true\)/);
  assert.match(selfHost, /COALESCE\(us\.leaderboard_anonymous, false\)/);
  assert.match(selfHost, /isAnonymous \? "Anonymous"/);
  assert.match(selfHost, /privacy\.isPublic/);

  const preload = read("dashboard/src/lib/dashboard-preload.js");
  assert.match(preload, /invalidateLeaderboardPreloadState/);
  const settings = read("dashboard/src/components/settings/useAccountProfileSettings.js");
  assert.match(settings, /invalidateLeaderboardPreloadState\(\)/);
});
test("the grants migration targets the exact RPC signature and keeps anon/authenticated out", async () => {
  const db = await createFixture();
  try {
    await db.exec(fs.readFileSync(path.join(ROOT, "migrations", "20261205120100_leaderboard-public-privacy-grants.sql"), "utf8"));
    const row = (await db.query(`SELECT
      pg_get_function_identity_arguments('public.leaderboard_public_page(text,date,date,integer,integer,uuid[],uuid)'::regprocedure) AS args,
      has_function_privilege('anon', 'public.leaderboard_public_page(text,date,date,integer,integer,uuid[],uuid)', 'EXECUTE') AS anon_exec,
      has_function_privilege('authenticated', 'public.leaderboard_public_page(text,date,date,integer,integer,uuid[],uuid)', 'EXECUTE') AS auth_exec,
      has_function_privilege('project_admin', 'public.leaderboard_public_page(text,date,date,integer,integer,uuid[],uuid)', 'EXECUTE') AS admin_exec`)).rows[0];
    assert.match(row.args, /p_focus_user_id uuid$/);
    assert.equal(row.anon_exec, false);
    assert.equal(row.auth_exec, false);
    assert.equal(row.admin_exec, true);
  } finally {
    await db.close();
  }
});
