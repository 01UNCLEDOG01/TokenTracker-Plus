"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { Readable } = require("node:stream");

const { createLocalApiHandler } = require("../src/lib/local-api");
const { OfficialAccountSyncService } = require("../src/lib/official-account/sync-service");
const { createLocalLedgerFusionRowsProvider } = require("../src/lib/official-account/fusion-input");
const { AppServerClient } = require("../src/lib/official-account/app-server-client");
const {
  makeTempDir,
  rmTempDir,
  createFakeSpawn,
  syntheticAccountRead,
  syntheticUsage,
} = require("./helpers/official-account-fixtures");

test("a local correction inside a TTL cannot reuse an old supplement with either clock representation", () => {
  for (const asDate of [false, true]) {
    let local = 40, now = Date.parse("2026-12-01T00:00:00Z");
    const service = {
      now: () => asDate ? new Date(now) : now,
      supplementTtlMs: 60_000,
      getDashboardPayload() {
        this._supplementView = { computed_at_ms: now, supplement: { tokens: Math.max(0, 100 - local) } };
      },
    };
    const total = () => local + OfficialAccountSyncService.prototype.getSupplementView.call(service).tokens;
    assert.equal(total(), 100);
    local = 70;
    now += 11000;
    assert.equal(total(), 100);
  }
});

function discoveryFixture() {
  return {
    platform: process.platform,
    preference: "auto",
    found: true,
    candidates: [],
    selected: {
      path: "C:/synthetic/codex.exe",
      kind: "npm-cli",
      version: "0.165.0",
      source: "synthetic-fixture",
    },
  };
}

function makeSupplement({ tokens, workspace = "ws-rev-a", day = "2026-12-24" }) {
  return {
    status: "computed",
    supplement_tokens: String(tokens),
    official_total_tokens: String(tokens),
    local_overlap_tokens: "0",
    workspace_scope_key: workspace,
    official_window: { from: day, to: day },
    precision: { level: "conservative", caveats: [] },
    dedupe_rule: "per_day_floor",
    formula: "sum(max(0, official_day - local_codex_overlap_day))",
    days_with_official: 1,
    days_local_exceeds_official: 0,
    days: [{ date: day, supplement_tokens: String(tokens) }],
    other_workspaces: [],
    reasons: [],
  };
}

function makeHarness(t, officialAccountService, queueRows = [], handlerOptions = {}) {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tt-supp-snap-"));
  t.after(() => {
    fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const queuePath = path.join(dataRoot, "queue.jsonl");
  const content = queueRows.map((row) => JSON.stringify(row)).join("\n");
  fs.writeFileSync(queuePath, content ? `${content}\n` : "", "utf8");

  const handler = createLocalApiHandler({
    queuePath,
    trackerDataDir: dataRoot,
    officialAccountService,
    ...handlerOptions,
  });

  async function request(method, urlPath, { headers = {}, body = null } = {}) {
    let responseBody = "";
    let statusCode = 200;
    const chunks = body === null ? [] : [Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8")];
    const req = Readable.from(chunks);
    req.method = method;
    req.url = urlPath;
    req.headers = { host: "127.0.0.1", ...headers };
    const res = {
      statusCode: 200,
      setHeader() {},
      writeHead(code) {
        this.statusCode = code;
      },
      end(value) {
        statusCode = this.statusCode;
        responseBody = value ? String(value) : "";
      },
    };
    await handler(req, res, new URL(`http://127.0.0.1${urlPath}`));
    return { statusCode, payload: responseBody ? JSON.parse(responseBody) : null };
  }

  return {
    dataRoot,
    queuePath,
    get: (urlPath, opts) => request("GET", urlPath, opts),
    post: (urlPath, opts) => request("POST", urlPath, opts),
  };
}

test("usage-summary reads getSupplementView once per request to avoid torn tokens/cost/rolling", async (t) => {
  const day = new Date().toISOString().slice(0, 10);
  let calls = 0;
  const views = [
    makeSupplement({ tokens: 1_000_000, workspace: "ws-rev-1", day }),
    // If the handler re-reads getSupplementView(), this second revision would
    // tear cost and rolling windows away from totals.official_supplement_tokens.
    makeSupplement({ tokens: 9_000_000, workspace: "ws-rev-2", day }),
  ];
  const service = {
    getSupplementView() {
      const idx = Math.min(calls, views.length - 1);
      calls += 1;
      return views[idx];
    },
  };
  const { get } = makeHarness(t, service, [
    {
      source: "codex",
      model: "gpt-5.2-codex",
      hour_start: `${day}T02:00:00.000Z`,
      input_tokens: 1_000_000,
      output_tokens: 100_000,
      cached_input_tokens: 0,
      total_tokens: 1_100_000,
    },
  ]);

  const { statusCode, payload } = await get(`/functions/tokentracker-usage-summary?from=${day}&to=${day}`);
  assert.equal(statusCode, 200);
  assert.equal(calls, 1, "usage-summary must call getSupplementView() exactly once");
  assert.equal(payload.totals.official_supplement_tokens, 1_000_000);
  assert.equal(payload.official_supplement.tokens, "1000000");
  assert.equal(payload.official_supplement.workspace_scope_key, "ws-rev-1");
  assert.equal(payload.rolling.last_7d.totals.official_supplement_tokens, 1_000_000);
  assert.equal(payload.rolling.last_30d.totals.official_supplement_tokens, 1_000_000);
  // Cost must also come strictly from rev-1 (1M tokens at the same rate as the
  // 1.1M local row => ~0.909x local cost), never from rev-2 (9M => ~8.18x).
  assert.ok(payload.totals.official_supplement_cost_usd > 0, "supplement cost must be computed");
  const expectedLocalRate = payload.totals.official_supplement_cost_usd / 1_000_000;
  const localTotalCost = Number(payload.totals.total_cost_usd) - payload.totals.official_supplement_cost_usd;
  const expectedSupplementCost = localTotalCost * (1_000_000 / 1_100_000);
  assert.ok(
    Math.abs(payload.totals.official_supplement_cost_usd - expectedSupplementCost) < 1e-4,
    `expected rev-1 cost ~${expectedSupplementCost}, got ${payload.totals.official_supplement_cost_usd} (rate ${expectedLocalRate})`,
  );
  assert.ok(
    payload.totals.official_supplement_cost_usd < expectedSupplementCost * 2,
    "supplement cost must not reflect torn rev-2 (9M tokens)",
  );
});

test("usage-summary handles thrown getSupplementView, personal scope, and unavailable status", async (t) => {
  const day = new Date().toISOString().slice(0, 10);
  const queueRows = [
    {
      source: "codex",
      model: "gpt-5.2-codex",
      hour_start: `${day}T02:00:00.000Z`,
      input_tokens: 1000,
      output_tokens: 100,
      cached_input_tokens: 0,
      total_tokens: 1100,
    },
    {
      source: "cursor",
      model: "claude-sonnet-4",
      hour_start: `${day}T03:00:00.000Z`,
      input_tokens: 500,
      output_tokens: 50,
      cached_input_tokens: 0,
      total_tokens: 550,
    },
  ];

  // 1) Throw on first call -> called once, returns 200 local-only.
  let throwCalls = 0;
  const throwingHarness = makeHarness(t, {
    getSupplementView() {
      throwCalls += 1;
      throw new Error("boom");
    },
  }, queueRows);
  const thrown = await throwingHarness.get(`/functions/tokentracker-usage-summary?from=${day}&to=${day}`);
  assert.equal(thrown.statusCode, 200);
  assert.equal(throwCalls, 1);
  assert.equal(thrown.payload.totals.total_tokens, 1650);
  assert.equal(thrown.payload.totals.official_supplement_tokens, undefined);
  assert.equal(thrown.payload.official_supplement, undefined);
  assert.equal(thrown.payload.rolling.last_7d.totals.official_supplement_tokens, undefined);

  // 2) Personal scope excludes account-level sources (cursor) while keeping codex
  //    in scope -> getSupplementView called exactly once, supplement included once.
  let scopedCalls = 0;
  const scopedHarness = makeHarness(t, {
    getSupplementView() {
      scopedCalls += 1;
      return makeSupplement({ tokens: 5_000_000, workspace: "ws-personal", day });
    },
  }, queueRows);
  const personal = await scopedHarness.get(`/functions/tokentracker-usage-summary?from=${day}&to=${day}&scope=personal`);
  assert.equal(personal.statusCode, 200);
  assert.equal(scopedCalls, 1);
  assert.equal(personal.payload.totals.local_total_tokens, 1100);
  assert.equal(personal.payload.totals.official_supplement_tokens, 5_000_000);
  assert.equal(personal.payload.totals.total_tokens, 5_001_100);

  // 3) Unavailable status -> called once, omitted from payload and rolling.
  let unavailableCalls = 0;
  const unavailableHarness = makeHarness(t, {
    getSupplementView() {
      unavailableCalls += 1;
      return { status: "unavailable", reasons: ["local_ledger_unavailable"] };
    },
  }, queueRows);
  const unavail = await unavailableHarness.get(`/functions/tokentracker-usage-summary?from=${day}&to=${day}`);
  assert.equal(unavail.statusCode, 200);
  assert.equal(unavailableCalls, 1);
  assert.equal(unavail.payload.totals.total_tokens, 1650);
  assert.equal(unavail.payload.totals.official_supplement_tokens, undefined);
  assert.equal(unavail.payload.official_supplement, undefined);
  assert.equal(unavail.payload.rolling.last_7d.totals.official_supplement_tokens, undefined);
  assert.equal(unavail.payload.rolling.last_30d.totals.official_supplement_tokens, undefined);
});

test("official-account range separates raw totals and distinguishes missing official days from zero supplement", async (t) => {
  const day = "2026-12-26";
  const supplement = makeSupplement({ tokens: 0, day });
  supplement.days[0].official_tokens = "100";
  supplement.days[0].local_overlap_tokens = "120";
  const { get } = makeHarness(t, {
    getDashboardPayload: () => ({
      current: { daily: [{ date: "2026-12-25", tokens: "900" }, { date: day, tokens: "100" }] },
      supplement,
    }),
  }, [
    { source: "codex", model: "gpt-6", hour_start: "2026-12-25T17:00:00.000Z", total_tokens: 115 },
    { source: "codex", model: "gpt-6", hour_start: "2026-12-25T17:00:00.000Z", total_tokens: 120 },
    { source: "codex", model: "gpt-6", hour_start: "2026-12-26T17:00:00.000Z", total_tokens: 40 },
    { source: "codex", model: "gpt-6", hour_start: "2026-12-26T09:00:00.000Z" },
    { source: "openai", model: "official", hour_start: "2026-12-26T00:00:00.000Z", total_tokens: 800 },
  ]);
  const readDay = (date) => get(
    `/functions/tokentracker-official-account?from=${date}&to=${date}&tz=Asia%2FShanghai`,
  );

  const observed = (await readDay(day)).payload;
  assert.deepEqual(observed.comparison_range, {
    local_codex_tokens: "120", official_tokens: "100", official_observed_days: 1,
  });
  assert.equal(observed.supplement_range.tokens, "0");

  const missing = (await readDay("2026-12-27")).payload;
  assert.deepEqual(missing.comparison_range, {
    local_codex_tokens: "40", official_tokens: null, official_observed_days: 0,
  });
  assert.equal(missing.supplement_range.tokens, null);
});

test("official-account GET reads getSupplementView at most once across supplement_range and settlement", async (t) => {
  let calls = 0;
  const views = [
    makeSupplement({ tokens: 2_000_000, workspace: "ws-first", day: "2026-12-24" }),
    makeSupplement({ tokens: 8_000_000, workspace: "ws-torn", day: "2026-12-24" }),
  ];
  const service = {
    getDashboardPayload() {
      return { ok: true };
    },
    getSupplementView() {
      const idx = Math.min(calls, views.length - 1);
      calls += 1;
      return views[idx];
    },
  };
  const { get } = makeHarness(t, service);

  const { statusCode, payload } = await get(
    "/functions/tokentracker-official-account?from=2026-12-24&to=2026-12-24",
  );
  assert.equal(statusCode, 200);
  assert.equal(calls, 1, "official-account GET must call getSupplementView() once");
  assert.equal(payload.supplement_range.tokens, "2000000");
  assert.equal(payload.settlement.workspace_scope_key, "ws-first");
});

test("official-account GET reuses inline officialPayload.supplement (non-null and explicit null) with zero extra getSupplementView calls", async (t) => {
  // Non-null inline supplement.
  let extraCalls1 = 0;
  const rev1 = makeSupplement({ tokens: 3_000_000, workspace: "ws-inline-1", day: "2026-12-24" });
  const h1 = makeHarness(t, {
    getDashboardPayload() {
      return { ok: true, supplement: rev1 };
    },
    getSupplementView() {
      extraCalls1 += 1;
      return makeSupplement({ tokens: 9_000_000, workspace: "ws-torn-2", day: "2026-12-24" });
    },
  });
  const res1 = await h1.get("/functions/tokentracker-official-account?from=2026-12-24&to=2026-12-24");
  assert.equal(res1.statusCode, 200);
  assert.equal(extraCalls1, 0, "must reuse inline supplement without calling getSupplementView()");
  assert.equal(res1.payload.supplement_range.tokens, "3000000");
  assert.equal(res1.payload.settlement.workspace_scope_key, "ws-inline-1");

  // Explicit null inline supplement (e.g. unbound or unresolvable binding).
  let extraCalls2 = 0;
  const h2 = makeHarness(t, {
    getDashboardPayload() {
      return { ok: true, supplement: null };
    },
    getSupplementView() {
      extraCalls2 += 1;
      return makeSupplement({ tokens: 7_000_000, workspace: "ws-stale-ghost", day: "2026-12-24" });
    },
  });
  const res2 = await h2.get("/functions/tokentracker-official-account?from=2026-12-24&to=2026-12-24");
  assert.equal(res2.statusCode, 200);
  assert.equal(extraCalls2, 0, "must honour explicit inline null without falling back to getSupplementView()");
  assert.equal(res2.payload.supplement_range, null);
  assert.equal(res2.payload.settlement.workspace_scope_key, null);
});

test("OfficialAccountSyncService clears ghost supplement on unbind when no explicit binding exists and invalidates TTL cache on mutations", async (t) => {
  const trackerDir = makeTempDir("tt-supp-svc-inv-");
  t.after(() => rmTempDir(trackerDir));
  const queuePath = path.join(trackerDir, "queue.jsonl");
  const day = "2026-12-24";
  fs.writeFileSync(
    queuePath,
    `${JSON.stringify({ source: "codex", hour_start: `${day}T01:00:00.000Z`, total_tokens: 1000 })}\n`,
    "utf8",
  );
  const dataDir = path.join(trackerDir, "official-account");
  let clockMs = Date.now();
  const clockRealStartMs = Date.now();
  let currentAccountId = "acct_alpha";
  let currentDayTokens = 5000;

  const service = new OfficialAccountSyncService({
    dataDir,
    now: () => new Date(clockMs + (Date.now() - clockRealStartMs)),
    supplementTtlMs: 60_000,
    discoverBinaryImpl: () => discoveryFixture(),
    retryOptions: { maxAttempts: 1, baseMs: 0, capMs: 0 },
    sleep: async () => {},
    localFusionRowsProvider: createLocalLedgerFusionRowsProvider(queuePath),
  });
  t.after(() => service.stop());

  service.adapter.clientFactory = (selected) => {
    const fake = createFakeSpawn({
      accountResponse: syntheticAccountRead({
        chatgptAccountId: currentAccountId,
        planType: currentAccountId === "acct_alpha" ? "plus" : "business",
      }),
      usageResponse: syntheticUsage({
        dates: [[day, currentDayTokens]],
      }),
    });
    const client = new AppServerClient({
      executable: selected.path,
      spawnImpl: fake.spawnImpl,
    });
    client.executableKind = selected.kind;
    client.clientVersion = selected.version;
    return client;
  };

  service.enable();
  const syncA = await service.syncNow({ reason: "manual" });
  assert.equal(syncA.ok, true, JSON.stringify(syncA));
  const viewA = service.getSupplementView();
  assert.equal(viewA.status, "computed");
  assert.equal(viewA.supplement_tokens, "4000");
  const scopeA = viewA.workspace_scope_key;

  // Sync a second account -> syncNow() must invalidate cached supplement immediately.
  currentAccountId = "acct_beta";
  currentDayTokens = 9000;
  const syncB = await service.syncNow({ reason: "manual" });
  assert.equal(syncB.ok, true, JSON.stringify(syncB));
  // Verify TTL cache itself is cleared by mutations even within supplementTtlMs.
  const cachedB = service.getSupplementView();
  assert.notEqual(cachedB.workspace_scope_key, scopeA);
  assert.equal(cachedB.supplement_tokens, "8000");
  const scopeB = cachedB.workspace_scope_key;
  assert.ok(service._supplementView, "supplement cache should be populated");

  // selectWorkspace(scopeA) must immediately clear cached wsB supplement.
  service.selectWorkspace(scopeA);
  assert.equal(service._supplementView, null, "selectWorkspace must invalidate _supplementView");
  const selectedA = service.getSupplementView();
  assert.equal(selectedA.workspace_scope_key, scopeA);
  assert.equal(selectedA.supplement_tokens, "4000");

  // unbindWorkspace(scopeB) followed by unbindWorkspace(scopeA) (no explicit binding)
  // must clear both getDashboardPayload().supplement and getSupplementView({ force: true }).
  service.selectWorkspace(scopeB);
  assert.equal(service.getSupplementView().workspace_scope_key, scopeB);
  service.unbindWorkspace(scopeB);
  assert.equal(service._supplementView, null, "unbindWorkspace must invalidate _supplementView");
  assert.equal(service.getSupplementView().workspace_scope_key, scopeA);

  service.unbindWorkspace(scopeA);
  const afterUnbindAll = service.getDashboardPayload();
  assert.equal(afterUnbindAll.current, null);
  assert.equal(afterUnbindAll.supplement, null, "ghost supplement must be cleared when no current workspace remains");
  assert.equal(service.getSupplementView({ force: true }), null);

  // rebindWorkspace(scopeA) must immediately invalidate cached null and restore scopeA.
  service.rebindWorkspace(scopeA);
  assert.equal(service._supplementView, null, "rebindWorkspace must invalidate _supplementView");
  const afterRebind = service.getSupplementView();
  assert.equal(afterRebind.workspace_scope_key, scopeA);
  assert.equal(afterRebind.supplement_tokens, "4000");

  // Same-account sync revising tokens must invalidate _supplementView immediately on completion.
  currentAccountId = "acct_alpha";
  currentDayTokens = 12_000;
  clockMs += 1000;
  const syncA2 = await service.syncNow({ reason: "manual" });
  assert.equal(syncA2.ok, true, JSON.stringify(syncA2));
  assert.equal(service._supplementView, null, "syncNow completion must invalidate _supplementView");
  assert.equal(service.getSupplementView().supplement_tokens, "11000");
});

test("POST /functions/tokentracker-official-account invalidates achievements cache immediately", async (t) => {
  const day = new Date().toISOString().slice(0, 10);
  let activeTokens = 1_000_000;
  const service = {
    getSupplementView() {
      return makeSupplement({ tokens: activeTokens, workspace: "ws-ach", day });
    },
    getDashboardPayload() {
      return { ok: true, supplement: makeSupplement({ tokens: activeTokens, workspace: "ws-ach", day }) };
    },
    async syncNow() {
      activeTokens = 20_000_000_000;
      return { ok: true };
    },
  };
  const { get, post } = makeHarness(
    t,
    service,
    [
      {
        source: "codex",
        model: "gpt-5.2-codex",
        hour_start: `${day}T02:00:00.000Z`,
        input_tokens: 1_000_000,
        output_tokens: 0,
        cached_input_tokens: 0,
        total_tokens: 1_000_000,
      },
    ],
    { achievementsCacheTtlMs: 60_000 },
  );

  // Warm achievements cache with 1M supplement (total ~2M => big_day/token_titan low).
  const firstAch = await get("/functions/tokentracker-achievements?refresh=1&tz=UTC");
  assert.equal(firstAch.statusCode, 200);
  const firstTitan = firstAch.payload.achievements.find((a) => a.id === "token_titan");
  assert.ok(firstTitan);
  const initialValue = Number(firstTitan.metric_value || 0);

  // Obtain local auth token and trigger POST sync (raises supplement to 20B).
  const authRes = await get("/api/local-auth");
  assert.equal(authRes.statusCode, 200);
  const postRes = await post("/functions/tokentracker-official-account", {
    headers: {
      "content-type": "application/json",
      "x-tokentracker-local-auth": authRes.payload.token,
      origin: "http://127.0.0.1:7680",
    },
    body: JSON.stringify({ action: "sync" }),
  });
  assert.equal(postRes.statusCode, 200);

  // Even without ?refresh=1 and inside the 60s cache TTL, achievements must reflect the new supplement.
  // Because cold implicit reads return stored disk cache when present, remove the disk cache check by asserting
  // that POST cleared the in-memory cache (serving fresh recomputed value via ?refresh=0 would fall through
  // to cold read; verify either immediate value update or updated token_titan in cold read path).
  const secondAch = await get("/functions/tokentracker-achievements?tz=UTC");
  assert.equal(secondAch.statusCode, 200);
  const secondTitan = secondAch.payload.achievements.find((a) => a.id === "token_titan");
  assert.ok(secondTitan);
  const updatedValue = Number(secondTitan.metric_value || 0);
  assert.ok(
    updatedValue > initialValue,
    `expected achievements cache to be invalidated after POST sync (${initialValue} -> ${updatedValue})`,
  );
});
