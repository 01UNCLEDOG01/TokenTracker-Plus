"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const Module = require("node:module");
const { randomUUID, createHash } = require("node:crypto");
const { test } = require("node:test");
const { build } = require("esbuild");
const { PGlite } = require("@electric-sql/pglite");

const { buildSupabaseMigrationSql, buildSupabaseSupplementalSql } = require("../scripts/supabase/build-migrations.cjs");
const { generateSupabaseFunctions } = require("../scripts/supabase/build-functions.cjs");
const { detectCloudProvider, functionUrlFor } = require("../src/lib/function-url");
const { resolveRuntimeConfig, isPublicAnonKey } = require("../src/lib/runtime-config");
const { createLocalApiHandler } = require("../src/lib/local-api");
const { mintAccessToken, fetchAccountUsage, __resetCloudAccountCacheForTests } = require("../src/lib/cloud-account");

const ROOT = path.resolve(__dirname, "..");

const identifier = (value) => {
  if (!/^[a-z_][a-z0-9_]*$/i.test(String(value).trim())) {
    throw new Error(`Unsupported SQL identifier: ${value}`);
  }
  return `"${String(value).trim()}"`;
};

async function startSupabaseSandbox(slugsToLoad) {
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
  const migrationSql = buildSupabaseMigrationSql();
  await db.exec(migrationSql);
  await db.exec(buildSupabaseSupplementalSql());

  const supabaseSdkEntry = require.resolve("@supabase/supabase-js", {
    paths: [path.join(ROOT, "dashboard")],
  });
  const handlers = {};
  for (const slug of slugsToLoad) {
    const entry = path.join(ROOT, "supabase", "functions", slug, "index.ts");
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
    handlers[slug] = compiled.exports.default || compiled.exports;
  }

  // Simulated ES256 JWT tokens (cannot be locally verified by HS256 JWT_SECRET;
  // forces Supabase Edge Functions through admin.auth.getUser(token)).
  const es256Jwt = (sub, role = "authenticated", exp = Math.floor(Date.now() / 1000) + 3600) => {
    const h = Buffer.from(JSON.stringify({ alg: "ES256", typ: "JWT" })).toString("base64url");
    const p = Buffer.from(JSON.stringify({ sub, role, exp, iss: "https://sandbox.supabase.co/auth/v1" })).toString("base64url");
    return `${h}.${p}.es256-signature`;
  };
  const sbServiceSecret = "sb_secret_sandbox_" + randomUUID();
  const sbPublishable = "sb_publishable_sandbox_" + randomUUID().replace(/-/g, "");
  const validUsers = new Set();

  let base = "";
  const originalFetch = globalThis.fetch;
  const previousDeno = globalThis.Deno;
  const env = {
    SUPABASE_URL: "",
    SUPABASE_SERVICE_ROLE_KEY: sbServiceSecret,
    SUPABASE_ANON_KEY: sbPublishable,
    TOKENTRACKER_CLOUD_ENVIRONMENT: "live",
    TOKENTRACKER_DASHBOARD_URL: "https://private.example.test",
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
      if (url.pathname.startsWith("/functions/v1/")) {
        const slug = url.pathname.slice("/functions/v1/".length);
        const handler = handlers[slug];
        if (!handler) {
          send(404, { error: `Function ${slug} not found` });
          return;
        }
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === "string") headers.set(k, v);
          else if (Array.isArray(v)) headers.set(k, v.join(", "));
        }
        const result = await handler(
          new Request(url, {
            method: req.method,
            headers,
            ...(raw && req.method !== "GET" && req.method !== "HEAD" ? { body: raw } : {}),
          }),
        );
        res.writeHead(result.status, Object.fromEntries(result.headers));
        res.end(Buffer.from(await result.arrayBuffer()));
        return;
      }

      if (url.pathname === "/auth/v1/authorize" && req.method === "GET") {
        // GoTrue answers with a 302 to the provider; the body is only a
        // fallback link. The local proxy must forward Location or browsers
        // render that body instead of continuing the login.
        res.writeHead(302, { Location: "https://github.com/login/oauth/authorize?client_id=sandbox" });
        res.end('<a href="https://github.com/login/oauth/authorize?client_id=sandbox">Found</a>.');
        return;
      }

      if (url.pathname === "/auth/v1/user" && req.method === "GET") {
        const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
        const parts = token.split(".");
        if (parts.length !== 3) {
          send(401, { error: "invalid_token" });
          return;
        }
        const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
        if (!claims?.sub || !validUsers.has(claims.sub)) {
          send(401, { error: "user_not_found" });
          return;
        }
        send(200, { id: claims.sub, email: `${claims.sub}@example.test`, role: "authenticated" });
        return;
      }

      if (url.pathname === "/auth/v1/token" && url.searchParams.get("grant_type") === "refresh_token") {
        const parsed = JSON.parse(raw || "{}");
        if (!String(parsed.refresh_token || "").startsWith("sb_rt_")) {
          send(400, { error: "invalid_refresh_token" });
          return;
        }
        const sub = parsed.refresh_token.slice("sb_rt_".length);
        if (!validUsers.has(sub)) {
          send(401, { error: "invalid_refresh_token" });
          return;
        }
        send(200, {
          access_token: es256Jwt(sub),
          refresh_token: `sb_rt_rot_${sub}`,
          token_type: "bearer",
          expires_in: 3600,
          user: { id: sub, email: `${sub}@example.test` },
        });
        return;
      }

      const authBearer = String(req.headers.authorization || "");
      const apiKeyHeader = String(req.headers.apikey || "");
      if (authBearer !== `Bearer ${sbServiceSecret}` && apiKeyHeader !== sbServiceSecret) {
        send(403, { message: "service_role key required" });
        return;
      }

      await db.transaction(async (tx) => {
        await tx.exec("SET LOCAL ROLE service_role");
        if (url.pathname.startsWith("/rest/v1/rpc/")) {
          const fn = url.pathname.slice("/rest/v1/rpc/".length);
          const args = JSON.parse(raw || "{}");
          const names = Object.keys(args);
          const values = names.map((name) =>
            args[name] && typeof args[name] === "object" && !Array.isArray(args[name])
              ? JSON.stringify(args[name])
              : args[name],
          );
          const sql = `SELECT ${identifier(fn)}(${names.map((name, i) => `${identifier(name)} => $${i + 1}`).join(",")}) AS r`;
          const result = await tx.query(sql, values);
          send(200, result.rows[0]?.r ?? null);
          return;
        }

        const table = identifier(url.pathname.slice("/rest/v1/".length));
        const args = [];
        const filters = [];
        for (const [key, value] of url.searchParams) {
          if (["select", "order", "limit", "offset", "columns", "on_conflict"].includes(key)) continue;
          const col = identifier(key);
          if (value === "is.null") filters.push(`${col} IS NULL`);
          else if (value === "not.is.null") filters.push(`${col} IS NOT NULL`);
          else if (value.startsWith("in.(")) {
            args.push(value.slice(4, -1).split(","));
            filters.push(`${col}::text = ANY($${args.length}::text[])`);
          } else {
            const at = value.indexOf(".");
            const op = { eq: "=", neq: "<>", gte: ">=", gt: ">", lte: "<=", lt: "<" }[value.slice(0, at)];
            if (!op) throw new Error(`Unsupported SQL filter ${key}=${value}`);
            args.push(value.slice(at + 1));
            filters.push(`${col} ${op} $${args.length}`);
          }
        }
        const where = filters.length ? ` WHERE ${filters.join(" AND ")}` : "";
        const selection = url.searchParams.get("select") || "*";
        const selected = selection === "*"
          ? "*"
          : selection.split(",").map(identifier).join(",");

        let result;
        if (req.method === "POST") {
          const rows = JSON.parse(raw);
          const rowList = Array.isArray(rows) ? rows : [rows];
          const names = Object.keys(rowList[0]);
          const values = rowList.flatMap((row) => names.map((name) => row[name]));
          const insertInto = `INSERT INTO ${table} (${names.map(identifier).join(",")}) VALUES ${
            rowList.map((_, r) => `(${names.map((__, c) => `$${r * names.length + c + 1}`).join(",")})`).join(",")
          }`;
          const onConflict = url.searchParams.get("on_conflict");
          if (onConflict) {
            const conflictNames = onConflict.split(",").map((c) => c.trim());
            const updateCols = names.filter((n) => !conflictNames.includes(n));
            const doUpdate = updateCols.length
              ? ` DO UPDATE SET ${updateCols.map((n) => `${identifier(n)}=EXCLUDED.${identifier(n)}`).join(",")}`
              : " DO NOTHING";
            result = await tx.query(
              `${insertInto} ON CONFLICT (${conflictNames.map(identifier).join(",")})${doUpdate} RETURNING ${selected}`,
              values,
            );
          } else {
            result = await tx.query(`${insertInto} RETURNING ${selected}`, values);
          }
        } else if (req.method === "PATCH") {
          const patch = JSON.parse(raw);
          const names = Object.keys(patch);
          const offset = args.length;
          args.push(...names.map((n) => patch[n]));
          result = await tx.query(
            `UPDATE ${table} SET ${names.map((n, i) => `${identifier(n)}=$${offset + i + 1}`).join(",")}${where} RETURNING ${selected}`,
            args,
          );
        } else {
          let sql = `SELECT ${selected} FROM ${table}${where}`;
          if (url.searchParams.has("order")) {
            sql += " ORDER BY " + url.searchParams.get("order").split(",").map((p) => {
              const [col, dir] = p.split(".");
              return `${identifier(col)} ${dir === "desc" ? "DESC" : "ASC"}`;
            }).join(",");
          }
          sql += ` LIMIT ${Math.min(100, Number(url.searchParams.get("limit")) || 100)} OFFSET ${Number(url.searchParams.get("offset")) || 0}`;
          result = await tx.query(sql, args);
        }

        if (req.headers.accept?.includes("vnd.pgrst.object")) {
          if (result.rows.length !== 1) {
            send(406, { code: "PGRST116", message: `Expected 1 row, got ${result.rows.length}` });
            return;
          }
          send(200, result.rows[0]);
        } else {
          send(200, result.rows);
        }
      });
    } catch (error) {
      if (process.env.TOKENTRACKER_SUPABASE_SANDBOX_DEBUG) console.error("[SANDBOX 500]", url.pathname, error.message);
      send(500, { code: error.code || "SUPABASE_SANDBOX_SQL", message: error.message });
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  env.SUPABASE_URL = base;

  globalThis.Deno = { env: { get: (key) => env[key] } };
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.url || input.href);
    if (url.origin !== base) throw new Error(`Unexpected external fetch: ${url.origin}`);
    return originalFetch(input, init);
  };

  return {
    db,
    base,
    rawFetch: originalFetch,
    publishableKey: sbPublishable,
    es256Jwt,
    async user() {
      const id = randomUUID();
      await db.query("INSERT INTO auth.users(id) VALUES ($1)", [id]);
      validUsers.add(id);
      return id;
    },
    async invoke(slug, body, bearer) {
      const url = functionUrlFor(base, slug, { anonKey: sbPublishable, cloudProvider: "supabase" });
      const res = await originalFetch(url, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: sbPublishable,
          ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const txt = await res.text();
      return { status: res.status, data: txt ? JSON.parse(txt) : null };
    },
    async close() {
      globalThis.fetch = originalFetch;
      if (previousDeno === undefined) delete globalThis.Deno;
      else globalThis.Deno = previousDeno;
      await new Promise((resolve) => server.close(resolve));
      await db.close();
    },
  };
}

test("Supabase provider detection and function URL routing keep InsForge and Supabase cleanly separated", () => {
  assert.equal(detectCloudProvider({ baseUrl: "https://xyzcompany.supabase.co" }), "supabase");
  assert.equal(detectCloudProvider({ baseUrl: "https://127.0.0.1:54321", anonKey: "sb_publishable_abc123" }), "supabase");
  assert.equal(detectCloudProvider({ baseUrl: "https://j2900.example.test", anonKey: "anon_" + "a".repeat(40) }), "insforge");

  assert.equal(
    functionUrlFor("https://xyzcompany.supabase.co", "tokentracker-ingest"),
    "https://xyzcompany.supabase.co/functions/v1/tokentracker-ingest",
  );
  assert.equal(
    functionUrlFor("https://j2900.example.test", "tokentracker-ingest"),
    "https://j2900.example.test/functions/tokentracker-ingest",
  );

  assert.equal(isPublicAnonKey("sb_publishable_testkey123456"), true);
  assert.equal(isPublicAnonKey("sb_secret_should_never_pass"), false);

  const rt = resolveRuntimeConfig({
    env: {
      TOKENTRACKER_SUPABASE_URL: "https://demo.supabase.co",
      TOKENTRACKER_SUPABASE_ANON_KEY: "sb_publishable_demo_key_1234",
    },
  });
  assert.equal(rt.cloudProvider, "supabase");
  assert.equal(rt.configurationError, null);
});

test("Supabase PGlite end-to-end: ES256 auth, device flow, Raccoon ingest, summary, perks sync, and local proxy", async (t) => {
  generateSupabaseFunctions();
  const sandbox = await startSupabaseSandbox([
    "tokentracker-device-flow-authorize",
    "tokentracker-device-flow-grant",
    "tokentracker-device-flow-poll",
    "tokentracker-device-token-issue",
    "tokentracker-ingest",
    "tokentracker-account-summary",
    "tokentracker-account-daily",
    "tokentracker-account-model-breakdown",
    "tokentracker-account-devices",
    "tokentracker-public-visibility",
    "tokentracker-badge-sync",
    "tokentracker-telemetry",
  ]);
  t.after(() => sandbox.close());

  const owner = await sandbox.user();
  const ownerJwt = sandbox.es256Jwt(owner);

  // 1. Device login flow
  const authz = await sandbox.invoke("tokentracker-device-flow-authorize", {
    client_info: "Supabase E2E CLI",
    machine_id: randomUUID(),
  });
  assert.equal(authz.status, 200, JSON.stringify(authz.data));
  assert.equal(authz.data.verification_uri, "https://private.example.test/device");

  const grant = await sandbox.invoke(
    "tokentracker-device-flow-grant",
    { user_code: authz.data.user_code },
    ownerJwt,
  );
  assert.equal(grant.status, 200, JSON.stringify(grant.data));

  const poll = await sandbox.invoke("tokentracker-device-flow-poll", {
    device_code: authz.data.device_code,
  });
  assert.equal(poll.status, 200, JSON.stringify(poll.data));
  assert.equal(poll.data.status, "approved");
  assert.ok(poll.data.device_token);

  // 2. Upload Raccoon + Codex buckets using issued opaque device_token
  const ingest = await sandbox.invoke(
    "tokentracker-ingest",
    {
      buckets: [
        {
          hour_start: "2026-10-27T05:00:00.000Z",
          source: "raccoon",
          model: "sn-deepseek-v4-1-flash-1017",
          input_tokens: 1_000_000,
          cached_input_tokens: 0,
          cache_creation_input_tokens: 0,
          output_tokens: 1_000_000,
          reasoning_output_tokens: 0,
          total_tokens: 2_000_000,
          billable_total_tokens: 2_000_000,
          total_cost_usd: 1.5,
          conversation_count: 1,
        },
        {
          hour_start: "2026-10-27T05:30:00.000Z",
          source: "raccoon",
          model: "sensenova-6.8-flash-lite",
          input_tokens: 500_000,
          cached_input_tokens: 0,
          cache_creation_input_tokens: 0,
          output_tokens: 100_000,
          reasoning_output_tokens: 0,
          total_tokens: 600_000,
          billable_total_tokens: 600_000,
          total_cost_usd: 0,
          conversation_count: 1,
        },
      ],
    },
    poll.data.device_token,
  );
  assert.equal(ingest.status, 200, JSON.stringify(ingest.data));

  // 3. Summary + Daily + Model Breakdown verified via ES256 user JWT
  const summary = await sandbox.invoke(
    "tokentracker-account-summary?from=2026-10-27&to=2026-10-27&tz=UTC",
    undefined,
    ownerJwt,
  );
  assert.equal(summary.status, 200, JSON.stringify(summary.data));
  assert.equal(Number(summary.data.totals.total_tokens), 2_600_000);
  assert.equal(Number(Number(summary.data.totals.total_cost_usd).toFixed(4)), 1.5);

  const devices = await sandbox.invoke(
    "tokentracker-account-devices?from=2026-10-27&to=2026-10-27&tz=UTC",
    undefined,
    ownerJwt,
  );
  assert.equal(devices.status, 200, JSON.stringify(devices.data));
  assert.equal(devices.data.devices.length, 1);

  // 4. Perks CAS sync via tokentracker-public-visibility
  const perksWrite = await sandbox.invoke(
    "tokentracker-public-visibility",
    {
      leaderboard_public: true,
      perks_claims: {
        schema: 3,
        providers: {
          qwen_work_once: { once: "claimed" },
        },
      },
    },
    ownerJwt,
  );
  assert.equal(perksWrite.status, 200, JSON.stringify(perksWrite.data));
  assert.equal(perksWrite.data.perks_claims.providers.qwen_work_once.once, "claimed");

  // 4b. Account daily, model breakdown, badge sync, and telemetry heartbeat
  const daily = await sandbox.invoke(
    "tokentracker-account-daily?from=2026-10-27&to=2026-10-27&tz=UTC",
    undefined,
    ownerJwt,
  );
  assert.equal(daily.status, 200, JSON.stringify(daily.data));
  assert.equal(Number(daily.data.data[0].total_tokens), 2_600_000);
  assert.equal(Number(Number(daily.data.data[0].total_cost_usd).toFixed(4)), 1.5);

  const breakdown = await sandbox.invoke(
    "tokentracker-account-model-breakdown?from=2026-10-27&to=2026-10-27&tz=UTC",
    undefined,
    ownerJwt,
  );
  assert.equal(breakdown.status, 200, JSON.stringify(breakdown.data));
  const raccoonSrc = breakdown.data.sources.find((s) => s.source === "raccoon");
  assert.ok(raccoonSrc);
  assert.equal(Number(Number(raccoonSrc.totals.total_cost_usd).toFixed(4)), 1.5);

  const badgeSync = await sandbox.invoke(
    "tokentracker-badge-sync",
    { device_id: devices.data.devices[0].id, badges: [{ id: "real_money", achieved: { bronze: "2026-10-27T05:00:00.000Z" } }] },
    ownerJwt,
  );
  assert.equal(badgeSync.status, 200, JSON.stringify(badgeSync.data));

  const telemetry = await sandbox.invoke("tokentracker-telemetry", {
    machine_hash: createHash("sha256").update("sandbox-machine").digest("hex"),
    app_version: "1.51.1",
    platform: "win32",
    shell: "windows",
  });
  assert.ok(telemetry.status === 200 || telemetry.status === 204, `Unexpected telemetry status: ${telemetry.status}`);

  // 5. cloud-account mintAccessToken + fetchAccountUsage talks to Supabase /auth/v1/token + /functions/v1/
  __resetCloudAccountCacheForTests();
  const minted = await mintAccessToken({
    baseUrl: sandbox.base,
    anonKey: sandbox.publishableKey,
    refreshToken: `sb_rt_${owner}`,
    fetchImpl: (u, init) => fetch(u, init),
  });
  assert.ok(minted.accessToken);
  assert.equal(minted.refreshToken, `sb_rt_rot_${owner}`);

  const accountSummary = await fetchAccountUsage({
    baseUrl: sandbox.base,
    anonKey: sandbox.publishableKey,
    refreshToken: `sb_rt_${owner}`,
    usageSlug: "tokentracker-usage-summary",
    searchParams: new URLSearchParams("from=2026-10-27&to=2026-10-27&tz=UTC"),
    fetchImpl: (u, init) => fetch(u, init),
  });
  assert.equal(Number(accountSummary.data.totals.total_tokens), 2_600_000);

  // 6. Local-api loopback proxy forwards /api/cloud/supabase/auth/v1/* + captures refresh_token
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "tt-sb-proxy-"));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  const trackerDir = path.join(tmpHome, ".tokentracker", "tracker");
  fs.mkdirSync(trackerDir, { recursive: true });
  const queuePath = path.join(trackerDir, "queue.jsonl");
  fs.writeFileSync(queuePath, "", "utf8");
  fs.writeFileSync(
    path.join(trackerDir, "config.json"),
    JSON.stringify({
      baseUrl: sandbox.base,
      anonKey: sandbox.publishableKey,
      cloudProvider: "supabase",
      dashboardUrl: "https://private.example.test",
    }),
  );

  const handler = createLocalApiHandler({ queuePath, trackerDataDir: trackerDir });
  const proxyServer = http.createServer((req, res) => {
    Promise.resolve(handler(req, res, new URL(req.url, "http://127.0.0.1"))).catch((e) => {
      res.statusCode = 500;
      res.end(e.message);
    });
  });
  await new Promise((r) => proxyServer.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => proxyServer.close(r)));
  const proxyPort = proxyServer.address().port;

  const rtRes = await sandbox.rawFetch(`http://127.0.0.1:${proxyPort}/api/runtime-config.js`);
  assert.equal(rtRes.status, 200);
  const rtScript = await rtRes.text();
  assert.ok(rtScript.includes('"cloudProvider":"supabase"'));

  const fnProxyRes = await sandbox.rawFetch(
    `http://127.0.0.1:${proxyPort}/api/cloud/functions/tokentracker-account-summary?from=2026-10-27&to=2026-10-27&tz=UTC`,
    { headers: { Origin: `http://127.0.0.1:${proxyPort}`, Authorization: `Bearer ${ownerJwt}` } },
  );
  assert.equal(fnProxyRes.status, 200);
  const fnProxyData = await fnProxyRes.json();
  assert.equal(Number(fnProxyData.totals.total_tokens), 2_600_000);

  const authProxyRes = await sandbox.rawFetch(
    `http://127.0.0.1:${proxyPort}/api/cloud/supabase/auth/v1/token?grant_type=refresh_token`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: `http://127.0.0.1:${proxyPort}`,
      },
      body: JSON.stringify({ refresh_token: `sb_rt_${owner}` }),
    },
  );
  assert.equal(authProxyRes.status, 200);
  const authProxyJson = await authProxyRes.json();
  assert.equal(authProxyJson.refresh_token, `sb_rt_rot_${owner}`);
  const cookiesSaved = JSON.parse(fs.readFileSync(path.join(trackerDir, "relay-cookies.json"), "utf8"));
  assert.ok(JSON.stringify(cookiesSaved).includes(`sb_rt_rot_${owner}`));

  // OAuth authorize redirects must survive the proxy: without Location the
  // system browser would render the 302 body instead of opening GitHub.
  const authorizeRes = await sandbox.rawFetch(
    `http://127.0.0.1:${proxyPort}/api/cloud/supabase/auth/v1/authorize?provider=github`,
    { headers: { Origin: `http://127.0.0.1:${proxyPort}` }, redirect: "manual" },
  );
  assert.equal(authorizeRes.status, 302);
  assert.equal(authorizeRes.headers.get("location"), "https://github.com/login/oauth/authorize?client_id=sandbox");
});

test("Supabase single-use refresh coordination prevents WebView/cloud-account collision and supports relay recovery", async (t) => {
  __resetCloudAccountCacheForTests();
  const previousTimeout = process.env.TOKENTRACKER_HTTP_TIMEOUT_MS;
  process.env.TOKENTRACKER_HTTP_TIMEOUT_MS = "150";
  t.after(() => {
    if (previousTimeout === undefined) delete process.env.TOKENTRACKER_HTTP_TIMEOUT_MS;
    else process.env.TOKENTRACKER_HTTP_TIMEOUT_MS = previousTimeout;
  });
  const seenRefreshTokens = [];
  let activeRt = "rt_gen_1";
  let seq = 1;
  let upstreamRefreshCount = 0;

  const expNear = Math.floor(Date.now() / 1000) + 10; // inside 60s skew so account read triggers refresh
  const makeJwt = (expSec) =>
    `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.${Buffer.from(JSON.stringify({ sub: "u-coop", exp: expSec })).toString("base64url")}.sig`;

  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyStr = Buffer.concat(chunks).toString("utf8");
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/auth/v1/token" && u.searchParams.get("grant_type") === "pkce") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        access_token: makeJwt(expNear),
        refresh_token: activeRt,
        expires_in: 10,
        user: { id: "u-coop", email: "coop@example.test" },
      }));
      return;
    }
    if (u.pathname === "/auth/v1/token" && u.searchParams.get("grant_type") === "refresh_token") {
      const parsed = JSON.parse(bodyStr || "{}");
      seenRefreshTokens.push(parsed.refresh_token);
      if (parsed.refresh_token !== activeRt) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: 400, error_code: "refresh_token_already_used", msg: "Invalid Refresh Token: Already Used" }));
        return;
      }
      upstreamRefreshCount += 1;
      seq += 1;
      activeRt = `rt_gen_${seq}`;
      await new Promise((resolve) => setTimeout(resolve, 350));
      const freshExp = Math.floor(Date.now() / 1000) + 3600;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        access_token: makeJwt(freshExp),
        refresh_token: activeRt,
        expires_in: 3600,
        user: { id: "u-coop", email: "coop@example.test" },
      }));
      return;
    }
    if (u.pathname === "/functions/v1/tokentracker-account-summary") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ totals: { total_tokens: 42 }, rolling: {} }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => upstream.close(r)));
  const upstreamPort = upstream.address().port;

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "tt-sb-coop-"));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  const trackerDir = path.join(tmpHome, ".tokentracker", "tracker");
  fs.mkdirSync(trackerDir, { recursive: true });
  const queuePath = path.join(trackerDir, "queue.jsonl");
  fs.writeFileSync(queuePath, "", "utf8");
  fs.writeFileSync(path.join(trackerDir, "cloud-sync-pref.json"), JSON.stringify({ enabled: true, changedAtMs: Date.now() }));
  fs.writeFileSync(path.join(trackerDir, "config.json"), JSON.stringify({
    baseUrl: `http://127.0.0.1:${upstreamPort}`,
    anonKey: "sb_publishable_testkey_123",
    cloudProvider: "supabase",
    httpTimeoutMs: 2_000,
    dashboardUrl: "https://private.example.test",
  }));

  const handler = createLocalApiHandler({ queuePath, trackerDataDir: trackerDir });
  const proxyServer = http.createServer((req, res) => {
    Promise.resolve(handler(req, res, new URL(req.url, "http://127.0.0.1"))).catch((e) => {
      res.statusCode = 500;
      res.end(e.message);
    });
  });
  await new Promise((r) => proxyServer.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => proxyServer.close(r)));
  const proxyBase = `http://127.0.0.1:${proxyServer.address().port}`;

  // 1. Browser completes PKCE login through proxy; proxy records rt_gen_1.
  const pkceRes = await fetch(`${proxyBase}/api/cloud/supabase/auth/v1/token?grant_type=pkce`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: proxyBase },
    body: JSON.stringify({ auth_code: "code-1" }),
  });
  assert.equal(pkceRes.status, 200);

  // 2. The short account read gives up while the single-use refresh is pending.
  const summaryUrl = `${proxyBase}/functions/tokentracker-usage-summary?from=2026-12-09&to=2026-12-09&tz=UTC&account=1`;
  const summaryRes = await fetch(summaryUrl);
  assert.equal(summaryRes.headers.get("x-tokentracker-account-fallback"), "transient-timeout");
  assert.equal(upstreamRefreshCount, 1);
  assert.deepEqual(seenRefreshTokens, ["rt_gen_1"]);

  // 3. WebView still holds OLD stale rt_gen_1 and sends it to proxy: proxy MUST NOT send rt_gen_1 upstream!
  const staleBrowserRefresh = await fetch(`${proxyBase}/api/cloud/supabase/auth/v1/token?grant_type=refresh_token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: proxyBase },
    body: JSON.stringify({ refresh_token: "rt_gen_1" }),
  });
  assert.equal(staleBrowserRefresh.status, 200);
  const staleRecoveredJson = await staleBrowserRefresh.json();
  assert.equal(staleRecoveredJson.refresh_token, "rt_gen_2");
  assert.equal(upstreamRefreshCount, 1, "should serve cached session without burning another refresh");
  const retriedSummary = await fetch(`${summaryUrl}&refresh=1`);
  assert.equal(retriedSummary.headers.get("x-tokentracker-account-view"), "1");

  // 4. WebView with cleared localStorage sends { use_relay: true } to recover from relay session.
  const relayRecoveryRes = await fetch(`${proxyBase}/api/cloud/supabase/auth/v1/token?grant_type=refresh_token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: proxyBase },
    body: JSON.stringify({ use_relay: true }),
  });
  assert.equal(relayRecoveryRes.status, 200);
  const relayRecoveredJson = await relayRecoveryRes.json();
  assert.equal(relayRecoveredJson.refresh_token, "rt_gen_2");
  assert.deepEqual(seenRefreshTokens, ["rt_gen_1"], "stale rt_gen_1 was never replayed upstream");
});
