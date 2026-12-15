"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const Module = require("node:module");
const path = require("node:path");
const { randomUUID, createHmac } = require("node:crypto");
const { test } = require("node:test");
const { build } = require("esbuild");
const { PGlite } = require("@electric-sql/pglite");

const {
  buildSupabaseMigrationSql,
  buildSupabaseSupplementalSql,
  buildSupabaseLeaderboardSql,
} = require("../scripts/supabase/build-migrations.cjs");
const { CLOUD_PARITY_BADGE_THRESHOLDS } = require("../src/lib/badge-thresholds");

const ROOT = path.resolve(__dirname, "..");
const CANDIDATE_SQL_PATH = path.join(
  ROOT,
  "supabase",
  "migrations-candidates",
  "20261216020000_badge_thresholds_ttplus.candidate.sql",
);

function extractRollbackSql(candidateSql) {
  const marker = "-- Rollback SQL";
  const idx = candidateSql.indexOf(marker);
  assert.ok(idx >= 0, "candidate migration must include Rollback SQL");
  return candidateSql
    .slice(idx)
    .split(/\r?\n/)
    .filter((line) => /^--\s*(BEGIN|UPDATE|COMMIT)/.test(line))
    .map((line) => line.replace(/^--\s*/, ""))
    .join("\n");
}

async function createBadgeTestSandbox() {
  const db = new PGlite();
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
  await db.exec(buildSupabaseSupplementalSql());
  await db.exec(buildSupabaseLeaderboardSql());

  const supabaseSdkEntry = require.resolve("@supabase/supabase-js", {
    paths: [path.join(ROOT, "dashboard")],
  });
  const entry = path.join(ROOT, "supabase", "functions", "tokentracker-badge-sync", "index.ts");
  const output = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    target: "node20",
    logLevel: "silent",
    alias: {
      "npm:@supabase/supabase-js@2": supabaseSdkEntry,
      "@supabase/supabase-js": supabaseSdkEntry,
    },
  });
  const compiled = new Module(entry, module);
  compiled.filename = entry;
  compiled.paths = Module._nodeModulePaths(path.dirname(entry));
  compiled._compile(output.outputFiles[0].text, entry);
  const badgeSyncHandler = compiled.exports.default || compiled.exports;

  const secret = "badge-impact-secret-" + randomUUID();
  const hs256Jwt = (sub) => {
    const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const p = Buffer.from(JSON.stringify({ sub, role: "authenticated", exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url");
    return `${h}.${p}.${createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url")}`;
  };

  let base = "";
  const originalFetch = globalThis.fetch;
  const previousDeno = globalThis.Deno;
  const env = {
    SUPABASE_URL: "",
    SUPABASE_SERVICE_ROLE_KEY: hs256Jwt(randomUUID()),
    SUPABASE_ANON_KEY: "anon-key",
    JWT_SECRET: secret,
  };

  const server = http.createServer(async (req, res) => {
    const send = (status, value) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url, base);
    try {
      if (url.pathname === "/functions/v1/tokentracker-badge-sync") {
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === "string") headers.set(k, v);
        }
        const out = await badgeSyncHandler(
          new Request(url, { method: req.method, headers, ...(raw ? { body: raw } : {}) }),
        );
        send(out.status, await out.json());
        return;
      }
      if (url.pathname === "/auth/v1/user" && req.method === "GET") {
        const tok = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
        const claims = JSON.parse(Buffer.from(tok.split(".")[1], "base64url").toString("utf8"));
        send(200, { id: claims.sub, email: `${claims.sub}@example.test`, role: "authenticated" });
        return;
      }
      if (url.pathname.startsWith("/rest/v1/tokentracker_account_badges")) {
        const params = url.searchParams;
        if (req.method === "GET") {
          const userId = (params.get("user_id") || "").replace(/^eq\./, "");
          const inRaw = params.get("badge_id") || "";
          let rows;
          if (inRaw.startsWith("in.(")) {
            const ids = inRaw.slice(4, -1).split(",");
            rows = (await db.query(
              "SELECT * FROM public.tokentracker_account_badges WHERE user_id = $1 AND badge_id = ANY($2::text[])",
              [userId, ids],
            )).rows;
          } else {
            rows = (await db.query(
              "SELECT * FROM public.tokentracker_account_badges WHERE user_id = $1",
              [userId],
            )).rows;
          }
          send(200, rows);
          return;
        }
        if (req.method === "POST") {
          const parsed = JSON.parse(raw);
          const rows = Array.isArray(parsed) ? parsed : [parsed];
          for (const r of rows) {
            await db.query(
              `INSERT INTO public.tokentracker_account_badges (user_id, badge_id, achieved, earned_values, tier, device_id, updated_at)
               VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6, COALESCE($7::timestamptz, now()))
               ON CONFLICT (user_id, badge_id) DO UPDATE SET
                 achieved = EXCLUDED.achieved,
                 earned_values = EXCLUDED.earned_values,
                 tier = EXCLUDED.tier,
                 device_id = EXCLUDED.device_id,
                 updated_at = EXCLUDED.updated_at`,
              [r.user_id, r.badge_id, JSON.stringify(r.achieved || {}), JSON.stringify(r.earned_values ?? null), r.tier, r.device_id ?? "", r.updated_at ?? null],
            );
          }
          send(201, rows);
          return;
        }
      }
      send(404, { error: `Unhandled ${req.method} ${url.pathname}` });
    } catch (err) {
      send(500, { message: err.message });
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  env.SUPABASE_URL = base;
  globalThis.Deno = { env: { get: (k) => env[k] } };
  globalThis.fetch = (input, init) => originalFetch(input, init);

  return {
    db,
    base,
    jwt: hs256Jwt,
    async close() {
      globalThis.fetch = originalFetch;
      if (previousDeno === undefined) delete globalThis.Deno;
      else globalThis.Deno = previousDeno;
      await new Promise((resolve) => server.close(resolve));
      await db.close();
    },
  };
}

test("badge candidate migration preserves active account_badges, resists old-client downgrade, and supports clean rollback", async (t) => {
  const sb = await createBadgeTestSandbox();
  t.after(() => sb.close());

  const userId = randomUUID();
  await sb.db.query("INSERT INTO auth.users(id) VALUES ($1)", [userId]);

  // Seed production-equivalent account_badges rows
  const seedBadges = [
    ["polyglot", 4, { bronze: "2026-06-17T00:00:00.000Z", silver: "2026-07-08T00:00:00.000Z", gold: "2026-08-17T00:00:00.000Z", diamond: "2026-10-02T00:00:00.000Z" }, { bronze: 6, silver: 18, gold: 40, diamond: 82 }],
    ["multitool", 4, { bronze: "2026-06-18T00:00:00.000Z", silver: "2026-07-30T00:00:00.000Z", gold: "2026-08-19T00:00:00.000Z", diamond: "2026-10-04T00:00:00.000Z" }, { bronze: 3, silver: 6, gold: 12, diamond: 21 }],
    ["multitool_day", 4, { bronze: "2026-06-18T00:00:00.000Z", silver: "2026-07-20T00:00:00.000Z", gold: "2026-08-24T00:00:00.000Z", diamond: "2026-10-04T00:00:00.000Z" }, { bronze: 2, silver: 4, gold: 6, diamond: 8 }],
    ["grand_slam", 3, { bronze: "2026-11-12T00:00:00.000Z", silver: "2026-11-12T00:00:00.000Z", gold: "2026-11-12T00:00:00.000Z", diamond: null }, { bronze: 5, silver: 12, gold: 25, diamond: null }],
  ];
  for (const [id, tier, achieved, earnedValues] of seedBadges) {
    await sb.db.query(
      "INSERT INTO public.tokentracker_account_badges (user_id, badge_id, tier, achieved, earned_values, device_id) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, 'dev-1')",
      [userId, id, tier, JSON.stringify(achieved), JSON.stringify(earnedValues)],
    );
  }

  // Apply candidate migration
  const candidateSql = fs.readFileSync(CANDIDATE_SQL_PATH, "utf8");
  await sb.db.exec(candidateSql);

  // 1) Catalog matches TT-plus authoritative thresholds
  const cat = (await sb.db.query(
    "SELECT badge_id, bronze::int, silver::int, gold::int, diamond::int FROM public.tokentracker_badge_catalog WHERE badge_id IN ('polyglot','multitool','multitool_day','grand_slam') ORDER BY badge_id",
  )).rows;
  for (const row of cat) {
    assert.deepEqual([row.bronze, row.silver, row.gold, row.diamond], CLOUD_PARITY_BADGE_THRESHOLDS[row.badge_id]);
  }

  // 2) Active account_badges untouched & user_badges remains 0 rows
  assert.equal((await sb.db.query("SELECT count(*)::int AS n FROM public.tokentracker_user_badges")).rows[0].n, 0);
  const abAfter = (await sb.db.query(
    "SELECT badge_id, tier, achieved, earned_values FROM public.tokentracker_account_badges WHERE user_id = $1 ORDER BY badge_id",
    [userId],
  )).rows;
  assert.equal(abAfter.length, 4);
  assert.equal(abAfter.find((r) => r.badge_id === "grand_slam").tier, 3);
  assert.equal(abAfter.find((r) => r.badge_id === "polyglot").tier, 4);

  // 3) Old client re-uploads partial/lower tiers without earned_values -> monotonic union preserves high-water tiers & earned_values
  const res = await fetch(`${sb.base}/functions/v1/tokentracker-badge-sync`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${sb.jwt(userId)}`,
    },
    body: JSON.stringify({
      device_id: "old-client-v1",
      badges: [
        { id: "grand_slam", achieved: { bronze: "2026-11-12T00:00:00.000Z", silver: "2026-11-12T00:00:00.000Z", gold: null, diamond: null } },
        { id: "polyglot", achieved: { bronze: "2026-06-17T00:00:00.000Z", silver: "2026-07-08T00:00:00.000Z", gold: null, diamond: null } },
      ],
    }),
  });
  const resBody = await res.json();
  assert.equal(res.status, 200, JSON.stringify(resBody));

  const abReupload = (await sb.db.query(
    "SELECT badge_id, tier, achieved, earned_values FROM public.tokentracker_account_badges WHERE user_id = $1 ORDER BY badge_id",
    [userId],
  )).rows;
  const gs = abReupload.find((r) => r.badge_id === "grand_slam");
  const pg = abReupload.find((r) => r.badge_id === "polyglot");
  assert.equal(gs.tier, 3);
  assert.equal(gs.achieved.gold, "2026-11-12T00:00:00.000Z");
  assert.equal(gs.earned_values.gold, 25);
  assert.equal(pg.tier, 4);
  assert.equal(pg.earned_values.diamond, 82);

  // 4) Rollback SQL restores catalog without touching account_badges
  await sb.db.exec(extractRollbackSql(candidateSql));
  const rolled = (await sb.db.query(
    "SELECT badge_id, bronze::int, silver::int, gold::int, diamond::int FROM public.tokentracker_badge_catalog WHERE badge_id = 'grand_slam'",
  )).rows[0];
  assert.deepEqual([rolled.bronze, rolled.silver, rolled.gold, rolled.diamond], [3, 6, 9, 20]);
  assert.equal((await sb.db.query("SELECT tier FROM public.tokentracker_account_badges WHERE user_id = $1 AND badge_id = 'grand_slam'", [userId])).rows[0].tier, 3);
});

test("badge candidate migration on self-hosted DB keeps leaderboard_account_badges_compact and local-backend upsert monotonic", async (t) => {
  const sb = await createBadgeTestSandbox();
  t.after(() => sb.close());

  await sb.db.exec(fs.readFileSync(CANDIDATE_SQL_PATH, "utf8"));
  const uid = randomUUID();
  await sb.db.query("INSERT INTO auth.users(id) VALUES ($1)", [uid]);

  // 1) Active account_badges union served via leaderboard_account_badges_compact stays intact
  await sb.db.query(
    "INSERT INTO public.tokentracker_account_badges (user_id, badge_id, tier, achieved) VALUES ($1, 'grand_slam', 3, '{\"gold\":\"2026-11-12T00:00:00Z\"}'::jsonb)",
    [uid],
  );
  const compact = (await sb.db.query("SELECT public.leaderboard_account_badges_compact(ARRAY[$1]::uuid[]) AS c", [uid])).rows[0].c;
  assert.equal(compact[uid].badges[0].id, "grand_slam");
  assert.equal(compact[uid].badges[0].tier, 3);

  // 2) Pre-existing legacy tier=3 row in tokentracker_user_badges stays monotonic under local-backend upsert
  await sb.db.query(
    "INSERT INTO public.tokentracker_user_badges (user_id, badge_id, tier, metric_value, gold_at) VALUES ($1, 'grand_slam', 3, 9, now())",
    [uid],
  );
  await sb.db.query(
    `INSERT INTO public.tokentracker_user_badges (user_id, badge_id, tier, metric_value, bronze_at, meta, updated_at)
     VALUES ($1, 'grand_slam', 1, 9, now(), '{}'::jsonb, now())
     ON CONFLICT (user_id, badge_id) DO UPDATE SET
       tier = GREATEST(tokentracker_user_badges.tier, EXCLUDED.tier),
       metric_value = EXCLUDED.metric_value,
       bronze_at = COALESCE(tokentracker_user_badges.bronze_at, EXCLUDED.bronze_at),
       updated_at = now()`,
    [uid],
  );
  const row = (await sb.db.query(
    "SELECT tier FROM public.tokentracker_user_badges WHERE user_id = $1 AND badge_id = 'grand_slam'",
    [uid],
  )).rows[0];
  assert.equal(row.tier, 3);
});
