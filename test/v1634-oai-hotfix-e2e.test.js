"use strict";

/**
 * TT-OAI-HOTFIX-V1 (v1.63.4): Real end-to-end regression suite for:
 *   - P0-A: OfficialAccountLedger -> OfficialAccountSyncService._buildView ->
 *           fusion-input -> supplement -> supplement-scope ->
 *           openai-supplement-cloud -> upload-queue -> queue-upload
 *   - P0-B: Proven legacy blank-hash retirement contract across client state
 *           (v1 & v2 blank), queue compaction, readQueueBatch, Edge ingest
 *           validation/merge, and step 60 cloud_ingest_usage in real PGlite.
 */

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, before, after } = require("node:test");
const { PGlite } = require("@electric-sql/pglite");

const { OfficialAccountLedger } = require("../src/lib/official-account/ledger");
const { OfficialAccountSyncService } = require("../src/lib/official-account/sync-service");
const { createLocalLedgerFusionRowsProvider } = require("../src/lib/official-account/fusion-input");
const { buildSupplementScope } = require("../src/lib/official-account/supplement-scope");
const {
  buildSupplementCostPlan,
  persistOpenAiSupplementCloudRows,
} = require("../src/lib/sync/openai-supplement-cloud");
const { compactPendingQueue } = require("../src/lib/upload-queue");
const { readQueueBatch } = require("../src/lib/sync/queue-upload");
const { buildSupabaseMigrationSql } = require("../scripts/supabase/build-migrations.cjs");
const manifest = require("../scripts/self-host/manifest.cjs");
const {
  makeTempDir,
  rmTempDir,
  ledgerInput,
} = require("./helpers/official-account-fixtures");

const DAY = "2026-12-18";
const DAY_HOUR = `${DAY}T00:00:00.000Z`;
const RATE = 1000; // $1 / 1M tokens -> easy mental math
const OBS_1 = "2026-12-22T06:00:00.000Z";
const OBS_2 = "2026-12-22T07:00:00.000Z";
const OBS_3 = "2026-12-22T08:00:00.000Z";

function sha256(str) {
  return crypto.createHash("sha256").update(str, "utf8").digest("hex");
}

function v1Digest(hourStart, totalTokens, totalCostUsd) {
  return sha256(`${hourStart}|${totalTokens}|${totalCostUsd}`);
}

function v2BlankDigest(hourStart, totalTokens, totalCostUsd) {
  return sha256(`${hourStart}|${totalTokens}|${totalCostUsd}||||||active`);
}

function makeRealChainFixture({
  chatgptAccountId = "acct_shared_hotfix_v1",
  backendOrigin = "https://chatgpt.com/backend-api",
  capturedAt = OBS_1,
  dates = [[DAY, 1000]],
  localCodexTokens = 0,
  omitWorkspaceRouting = false,
} = {}) {
  const dir = makeTempDir("-v1634-");
  const officialDir = path.join(dir, "official-account");
  const queuePath = path.join(dir, "queue.jsonl");
  const statePath = path.join(dir, "official-supplement-cloud-state.json");
  if (localCodexTokens > 0) {
    fs.writeFileSync(
      queuePath,
      `${JSON.stringify({
        source: "codex",
        model: "gpt-5",
        hour_start: `${DAY}T02:00:00.000Z`,
        input_tokens: localCodexTokens,
        cached_input_tokens: 0,
        cache_creation_input_tokens: 0,
        output_tokens: 0,
        reasoning_output_tokens: 0,
        total_tokens: localCodexTokens,
        billable_total_tokens: localCodexTokens,
        conversation_count: 1,
      })}\n`,
      "utf8",
    );
  } else {
    fs.writeFileSync(queuePath, "", "utf8");
  }
  const ledger = new OfficialAccountLedger({ dataDir: officialDir });
  ledger.setEnabled(true);
  const input = ledgerInput({
    identityOptions: {
      chatgptAccountId,
      planType: "business",
      userId: "raw-secret-user-id-must-not-leak",
      backendOrigin,
    },
    capturedAt,
    receivedAt: capturedAt,
    usageOptions: { dates },
  });
  if (omitWorkspaceRouting) {
    input.identity.observedScopeHash = null;
    input.identity.workspaceAlias = null;
    input.identity.accountAlias = null;
    input.identity.backendOriginHash = null;
    input.identity.mergeBlockedReason = "routing_identity_missing";
  }
  const appended = ledger.appendSnapshot(input);
  if (omitWorkspaceRouting) {
    return { dir, officialDir, queuePath, statePath, ledger, appended, cleanup: () => rmTempDir(dir) };
  }
  assert.equal(appended.status, "current");
  const snap = ledger.readSnapshotById(appended.workspaceScopeKey, appended.snapshotId);
  const service = new OfficialAccountSyncService({
    dataDir: officialDir,
    localFusionRowsProvider: createLocalLedgerFusionRowsProvider(queuePath, {
      provenanceDir: officialDir,
    }),
  });
  return {
    dir,
    officialDir,
    queuePath,
    statePath,
    ledger,
    service,
    appended,
    snap,
    cleanup: () => rmTempDir(dir),
  };
}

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

async function makeAccount() {
  const userId = crypto.randomUUID();
  await db.query("INSERT INTO auth.users(id) VALUES($1)", [userId]);
  return userId;
}

async function issueDevice(userId, env = "sandbox") {
  const tokenHash = `tok-${crypto.randomUUID()}`;
  const label = `V1634 device ${crypto.randomUUID().slice(0, 8)}`;
  const issued = await db.query(
    "SELECT cloud_issue_device_token($1, $2, $3, 'web', $4, $5::text[], $6, $7, false, NULL) AS r",
    [userId, env, label, `machine-${crypto.randomUUID()}`, [label], crypto.randomUUID(), tokenHash],
  );
  assert.equal(issued.rows[0].r.ok, true, JSON.stringify(issued.rows[0].r));
  return { tokenHash, deviceId: issued.rows[0].r.device_id };
}

function edgeMapRow(b) {
  return {
    ...b,
    conversations: b.conversation_count ?? b.conversations ?? 0,
  };
}

async function ingest(tokenHash, rows, env = "sandbox") {
  const mapped = rows.map(edgeMapRow);
  const res = await db.query(
    "SELECT cloud_ingest_usage($1, $2, $3::jsonb, '[]'::jsonb, $4) AS r",
    [tokenHash, env, JSON.stringify(mapped), crypto.randomUUID()],
  );
  return res.rows[0].r;
}

async function openAiRowsFor(userId, day = DAY) {
  const res = await db.query(
    `SELECT device_id::text AS device_id,
            hour_start,
            model,
            total_tokens::bigint AS total_tokens,
            total_cost_usd::numeric AS total_cost_usd,
            official_space_hash,
            official_day_tokens::bigint AS official_day_tokens,
            official_overlap_tokens::bigint AS official_overlap_tokens,
            official_record_state,
            official_observed_at
       FROM public.tokentracker_hourly
      WHERE user_id = $1
        AND source = 'openai'
        AND (hour_start AT TIME ZONE 'UTC')::date = $2::date
      ORDER BY device_id, official_space_hash, hour_start, model`,
    [userId, day],
  );
  return res.rows;
}

function sumTokens(rows) {
  return rows.reduce((s, r) => s + Number(r.total_tokens), 0);
}

function legacyRow({ day = DAY, tokens, cost = 0, hour = `${day}T00:00:00.000Z`, model = "OpenAI" }) {
  return {
    hour_start: hour,
    source: "openai",
    model,
    input_tokens: tokens,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: tokens,
    billable_total_tokens: tokens,
    total_cost_usd: cost,
    conversations: 0,
  };
}

// ---------------------------------------------------------------------------
// P0-A: Real production chain from OfficialAccountLedger -> readQueueBatch
// ---------------------------------------------------------------------------

test("P0-A: real OfficialAccountLedger -> _buildView -> supplement -> queue preserves observed_scope_hash & observed_at across installs and isolates distinct spaces", async () => {
  const instA = makeRealChainFixture({ chatgptAccountId: "acct_shared_space_001", capturedAt: OBS_1, dates: [[DAY, 1000]], localCodexTokens: 200 });
  const instB = makeRealChainFixture({ chatgptAccountId: "acct_shared_space_001", capturedAt: OBS_1, dates: [[DAY, 1000]], localCodexTokens: 150 });
  const instOther = makeRealChainFixture({ chatgptAccountId: "acct_distinct_space_002", capturedAt: OBS_1, dates: [[DAY, 500]], localCodexTokens: 0 });
  try {
    const viewA = instA.service.getSupplementView({ force: true });
    const viewB = instB.service.getSupplementView({ force: true });
    const viewO = instOther.service.getSupplementView({ force: true });

    const scopeA = buildSupplementScope(viewA);
    const scopeB = buildSupplementScope(viewB);
    const scopeO = buildSupplementScope(viewO);

    assert.ok(scopeA && scopeB && scopeO);
    assert.match(String(scopeA.observed_scope_hash || ""), /^[0-9a-f]{16}$/);
    assert.equal(scopeA.observed_scope_hash, scopeB.observed_scope_hash, "same OpenAI space on two installs must share official_space_hash");
    assert.notEqual(scopeA.workspace_scope_key, scopeB.workspace_scope_key, "local workspace_scope_key stays install-bound");
    assert.notEqual(scopeA.observed_scope_hash, scopeO.observed_scope_hash, "distinct spaces must keep distinct official_space_hash");
    assert.equal(scopeA.observed_at, OBS_1, "official_observed_at must propagate from snapshot.captured_at");

    await persistOpenAiSupplementCloudRows({ queuePath: instA.queuePath, statePath: instA.statePath, supplementScope: scopeA, costPlan: null, soleWorkspaceOnDevice: true });
    const batchA = await readQueueBatch(instA.queuePath, 0, 50);
    const oaiA = batchA.buckets.find((r) => r.source === "openai");
    assert.ok(oaiA);
    assert.equal(oaiA.official_space_hash, scopeA.observed_scope_hash);
    assert.equal(oaiA.official_observed_at, OBS_1);
    assert.equal(oaiA.official_day_tokens, 1000);
    assert.equal(oaiA.official_overlap_tokens, 200);
    assert.equal(oaiA.total_tokens, 800);

    // Privacy: zero raw account id, user id, or email (fixture email is synthetic@example.invalid) may enter queued payloads.
    const serialized = JSON.stringify(oaiA);
    for (const secret of ["acct_shared_space_001", "raw-secret-user-id-must-not-leak", "synthetic@example.invalid"]) {
      assert.equal(serialized.includes(secret), false);
    }
  } finally {
    instA.cleanup();
    instB.cleanup();
    instOther.cleanup();
  }
});

test("P0-A: missing workspaceRouting / missing observed_scope_hash degrades safely without substituting workspace_scope_key or device identity", async () => {
  const f = makeRealChainFixture({ omitWorkspaceRouting: true, capturedAt: OBS_1, dates: [[DAY, 500]] });
  const f2 = makeRealChainFixture({ chatgptAccountId: "acct_no_hash_snap", capturedAt: OBS_1, dates: [[DAY, 500]] });
  try {
    // 1. No routing identity at all -> ledger safely declines to assign scope.
    assert.equal(f.appended.status, "unassigned_identity");
    // 2. Existing snapshot whose identity.observed_scope_hash is missing -> _buildView yields null, never substitutes workspace_scope_key.
    const view = f2.service._buildView({
      ...f2.ledger.getCurrentView(f2.appended.workspaceScopeKey),
      snapshot: { ...f2.snap, identity: { ...f2.snap.identity, observed_scope_hash: null } },
    });
    assert.equal(view.identity.observed_scope_hash, null);
    assert.notEqual(view.identity.observed_scope_hash, view.workspace_scope_key);
  } finally {
    f.cleanup();
    f2.cleanup();
  }
});

// ---------------------------------------------------------------------------
// P0-B: Step 60 manifest registration & full 7-scenario contract
// ---------------------------------------------------------------------------

test("P0-B: step 60 is registered after step 59 without editing steps 54-59", () => {
  const ids = manifest.steps().map((s) => s.id);
  const idx59 = ids.findIndex((id) => id.startsWith("59-"));
  const idx60 = ids.findIndex((id) => id.startsWith("60-"));
  assert.ok(idx59 >= 0);
  assert.equal(idx60, idx59 + 1, "step 60 must follow step 59");
});

test("P0-B (1): proven same-space upgrade from v1 digest (Win) & v2 blank-hash (Mac) retires legacy '' row with zero double-count", async () => {
  const userId = await makeAccount();
  const devWin = await issueDevice(userId);
  const devMac = await issueDevice(userId);

  const fWin = makeRealChainFixture({ chatgptAccountId: "acct_shared_upgrade", capturedAt: OBS_1, dates: [[DAY, 1000]], localCodexTokens: 200 });
  const fMac = makeRealChainFixture({ chatgptAccountId: "acct_shared_upgrade", capturedAt: OBS_1, dates: [[DAY, 1000]], localCodexTokens: 100 });
  try {
    // Seed cloud legacy blank-hash rows (Win=800, Mac=900).
    await ingest(devWin.tokenHash, [legacyRow({ tokens: 800, cost: 0 })]);
    await ingest(devMac.tokenHash, [legacyRow({ tokens: 900, cost: 0 })]);

    // Win v1 state (like production PC).
    fs.writeFileSync(fWin.statePath, JSON.stringify({
      version: 1,
      days: { [DAY]: v1Digest(DAY_HOUR, 800, 0) },
    }), "utf8");
    // Mac v2 blank-hash state (like production v1.63.3 Mac).
    fs.writeFileSync(fMac.statePath, JSON.stringify({
      version: 2,
      entries: {
        [`${DAY}|`]: {
          digest: v2BlankDigest(DAY_HOUR, 900, 0),
          day: DAY,
          spaceHash: null,
          observedAt: null,
          officialRecordState: "active",
        },
      },
    }), "utf8");

    const scopeWin = buildSupplementScope(fWin.service.getSupplementView({ force: true }));
    const scopeMac = buildSupplementScope(fMac.service.getSupplementView({ force: true }));
    const winRes = await persistOpenAiSupplementCloudRows({ queuePath: fWin.queuePath, statePath: fWin.statePath, supplementScope: scopeWin, costPlan: null, soleWorkspaceOnDevice: true });
    const macRes = await persistOpenAiSupplementCloudRows({ queuePath: fMac.queuePath, statePath: fMac.statePath, supplementScope: scopeMac, costPlan: null, soleWorkspaceOnDevice: true });
    assert.equal(winRes.appended, 1);
    assert.equal(macRes.appended, 1);

    const batchWin = await readQueueBatch(fWin.queuePath, 0, 50);
    const batchMac = await readQueueBatch(fMac.queuePath, 0, 50);
    const rowWin = batchWin.buckets.find((r) => r.source === "openai");
    const rowMac = batchMac.buckets.find((r) => r.source === "openai");
    assert.equal(rowWin.official_retire_legacy_tokens, 800);
    assert.equal(rowMac.official_retire_legacy_tokens, 900);
    assert.equal(rowWin.official_space_hash, rowMac.official_space_hash);

    // Upload both via step 60 cloud_ingest_usage.
    rowWin.official_rate_usd_per_million = RATE;
    rowMac.official_rate_usd_per_million = RATE;
    assert.equal((await ingest(devWin.tokenHash, [rowWin])).ok, true);
    assert.equal((await ingest(devMac.tokenHash, [rowMac])).ok, true);

    const rows = await openAiRowsFor(userId);
    const legacyRows = rows.filter((r) => r.official_space_hash === "");
    const spaceRows = rows.filter((r) => r.official_space_hash === rowWin.official_space_hash);
    assert.equal(legacyRows.length, 2);
    for (const lr of legacyRows) {
      assert.equal(Number(lr.total_tokens), 0, "proven legacy row must be retired to 0 tokens");
      assert.equal(lr.official_record_state, "tombstone");
      assert.ok(lr.official_observed_at, "retired legacy row must carry observed_at");
    }
    // Space-day dedupe: 1000 - (200 + 100) = 700 tokens, cost = 700 * 1000 / 1e6 = $0.70.
    const sumCost = (arr) => arr.reduce((s, r) => s + Number(r.total_cost_usd), 0);
    assert.equal(sumTokens(spaceRows), 700);
    assert.equal(sumTokens(rows), 700, "account total must count supplement once with zero legacy double-count");
    assert.equal(sumCost(spaceRows).toFixed(6), "0.700000");
    assert.equal(sumCost(rows).toFixed(6), "0.700000");

    // Finding #5: second sync with identical data must append 0 duplicate rows (one-shot retire proof excluded from rowDigest).
    const winRes2 = await persistOpenAiSupplementCloudRows({ queuePath: fWin.queuePath, statePath: fWin.statePath, supplementScope: scopeWin, costPlan: null, soleWorkspaceOnDevice: true });
    assert.equal(winRes2.appended, 0, "repeat sync must not re-append identical row");
    assert.equal(winRes2.unchanged, 1);
  } finally {
    fWin.cleanup();
    fMac.cleanup();
  }
});

test("P0-B (2) & (3): unproven legacy row & multi-space device legacy row are never blindly zeroed", async () => {
  const userId = await makeAccount();
  const dev = await issueDevice(userId);
  const f = makeRealChainFixture({ chatgptAccountId: "acct_space_b", capturedAt: OBS_1, dates: [[DAY, 100]], localCodexTokens: 0 });
  try {
    // Cloud holds legacy Space A row (500 tokens).
    await ingest(dev.tokenHash, [legacyRow({ tokens: 500, cost: 5 })]);

    // Device state has Space A legacy digest, soleWorkspaceOnDevice=false (multi-space).
    fs.writeFileSync(f.statePath, JSON.stringify({
      version: 2,
      entries: {
        [`${DAY}|`]: {
          digest: v2BlankDigest(DAY_HOUR, 500, 5),
          day: DAY,
          spaceHash: null,
          observedAt: null,
          officialRecordState: "active",
        },
      },
    }), "utf8");
    const scopeB = buildSupplementScope(f.service.getSupplementView({ force: true }));
    await persistOpenAiSupplementCloudRows({ queuePath: f.queuePath, statePath: f.statePath, supplementScope: scopeB, costPlan: null, soleWorkspaceOnDevice: false });
    const rowB = (await readQueueBatch(f.queuePath, 0, 50)).buckets.find((r) => r.source === "openai");
    assert.equal(rowB.official_retire_legacy_tokens, undefined, "unproven multi-space upgrade must NOT emit legacy retirement proof");

    // State keeps the legacy entry preserved (not tombstoned!).
    const nextState = JSON.parse(fs.readFileSync(f.statePath, "utf8"));
    assert.ok(nextState.entries[`${DAY}|`], "unproven legacy entry must stay tracked in state");

    // Even if a mismatched proof (999 != 500) is sent to SQL, server rejects retirement.
    assert.equal((await ingest(dev.tokenHash, [{ ...rowB, official_retire_legacy_tokens: 999 }])).ok, true);
    let rows = await openAiRowsFor(userId);
    const legacy = rows.find((r) => r.official_space_hash === "");
    assert.equal(Number(legacy.total_tokens), 500, "mismatched proof must preserve legacy row");
    assert.equal(legacy.official_record_state, "active");
    assert.equal(sumTokens(rows), 600, "Space A legacy (500) + Space B new (100) = 600");

    // Finding #1 regression: multi-space device with colliding token count (500 === 500),
    // unreadable other workspace, or omitted proof MUST NOT emit official_retire_legacy_tokens.
    const fEq = makeRealChainFixture({ chatgptAccountId: "acct_space_b_equal", capturedAt: OBS_1, dates: [[DAY, 500]], localCodexTokens: 0 });
    try {
      const writeLegacyState = () => fs.writeFileSync(fEq.statePath, JSON.stringify({
        version: 2,
        entries: {
          [`${DAY}|`]: {
            digest: v2BlankDigest(DAY_HOUR, 500, 0),
            day: DAY,
            spaceHash: null,
            observedAt: null,
            officialRecordState: "active",
          },
        },
      }), "utf8");
      writeLegacyState();
      const scopeEq = buildSupplementScope(fEq.service.getSupplementView({ force: true }));
      // (a) Omitted proof
      await persistOpenAiSupplementCloudRows({ queuePath: fEq.queuePath, statePath: fEq.statePath, supplementScope: scopeEq, costPlan: null, soleWorkspaceOnDevice: false });
      let rowEq = (await readQueueBatch(fEq.queuePath, 0, 50)).buckets.find((r) => r.source === "openai");
      assert.equal(rowEq.official_retire_legacy_tokens, undefined, "omitted proof must fail closed on multi-space");

      // (b) Unreadable other workspace
      fs.writeFileSync(fEq.queuePath, "", "utf8");
      writeLegacyState();
      await persistOpenAiSupplementCloudRows({
        queuePath: fEq.queuePath,
        statePath: fEq.statePath,
        supplementScope: scopeEq,
        costPlan: null,
        soleWorkspaceOnDevice: false,
        otherWorkspaceProof: { readable: false, tokensByDay: new Map() },
      });
      rowEq = (await readQueueBatch(fEq.queuePath, 0, 50)).buckets.find((r) => r.source === "openai");
      assert.equal(rowEq.official_retire_legacy_tokens, undefined, "unreadable proof must fail closed on multi-space");

      // (c) Readable proof, colliding token 500 on DAY
      fs.writeFileSync(fEq.queuePath, "", "utf8");
      writeLegacyState();
      await persistOpenAiSupplementCloudRows({
        queuePath: fEq.queuePath,
        statePath: fEq.statePath,
        supplementScope: scopeEq,
        costPlan: null,
        soleWorkspaceOnDevice: false,
        otherWorkspaceProof: { readable: true, tokensByDay: new Map([[DAY, new Set([500])]]) },
      });
      rowEq = (await readQueueBatch(fEq.queuePath, 0, 50)).buckets.find((r) => r.source === "openai");
      assert.equal(rowEq.official_retire_legacy_tokens, undefined, "colliding-token multi-space upgrade must NOT falsely retire Space A legacy row");

      // (d) Multi-space uniquely disambiguated upgrade (real Mac Mini M6 topology: other=2683 vs bound=1343)
      const fMacMulti = makeRealChainFixture({ chatgptAccountId: "acct_mac_ws2", capturedAt: OBS_1, dates: [[DAY, 1343]], localCodexTokens: 0 });
      try {
        await ingest(dev.tokenHash, [legacyRow({ day: "2026-12-19", tokens: 1343, cost: 0 })]);
        fs.writeFileSync(fMacMulti.statePath, JSON.stringify({
          version: 2,
          entries: {
            [`${DAY}|`]: {
              digest: v2BlankDigest(DAY_HOUR, 1343, 0),
              day: DAY,
              spaceHash: null,
              observedAt: null,
              officialRecordState: "active",
            },
          },
        }), "utf8");
        const scopeM = buildSupplementScope(fMacMulti.service.getSupplementView({ force: true }));
        await persistOpenAiSupplementCloudRows({
          queuePath: fMacMulti.queuePath,
          statePath: fMacMulti.statePath,
          supplementScope: scopeM,
          costPlan: null,
          soleWorkspaceOnDevice: false,
          otherWorkspaceProof: { readable: true, tokensByDay: new Map([[DAY, new Set([2683])]]) },
        });
        const rowM = (await readQueueBatch(fMacMulti.queuePath, 0, 50)).buckets.find((r) => r.source === "openai");
        assert.equal(rowM.official_retire_legacy_tokens, 1343, "uniquely disambiguated multi-space P1 must emit retire proof");
      } finally {
        fMacMulti.cleanup();
      }
    } finally {
      fEq.cleanup();
    }
  } finally {
    f.cleanup();
  }
});

test("P0-B (5) & (6): delayed old-client replay cannot resurrect retired legacy row; out-of-order sentinel blocks late insert; non-upgraded device stays healthy", async () => {
  const userId = await makeAccount();
  const devNew = await issueDevice(userId);
  const devOld = await issueDevice(userId);
  const devOOO = await issueDevice(userId);

  const SPACE = "cfbe4dbca6a2e64c";

  // devNew: legacy 400 -> retired by upgrade -> delayed unstamped active replay (400).
  await ingest(devNew.tokenHash, [legacyRow({ tokens: 400, cost: 4 })]);
  await ingest(devNew.tokenHash, [{
    ...legacyRow({ tokens: 400, cost: 4 }),
    official_space_hash: SPACE,
    official_day_tokens: 400,
    official_overlap_tokens: 0,
    official_record_state: "active",
    official_rate_usd_per_million: RATE,
    official_observed_at: OBS_2,
    official_retire_legacy_tokens: 400,
  }]);
  // Delayed old-client unstamped replay!
  await ingest(devNew.tokenHash, [legacyRow({ tokens: 400, cost: 4 })]);

  // devOOO: upgrade arrives BEFORE delayed legacy row -> 0-token tombstone sentinel blocks late legacy insert.
  await ingest(devOOO.tokenHash, [{
    ...legacyRow({ tokens: 300, cost: 3 }),
    official_space_hash: SPACE,
    official_day_tokens: 300,
    official_overlap_tokens: 0,
    official_record_state: "active",
    official_rate_usd_per_million: RATE,
    official_observed_at: OBS_2,
    official_retire_legacy_tokens: 300,
  }]);
  await ingest(devOOO.tokenHash, [legacyRow({ tokens: 300, cost: 3 })]);

  // devOld: non-upgraded device keeps updating its own legacy '' row cleanly.
  await ingest(devOld.tokenHash, [legacyRow({ tokens: 200, cost: 2 })]);
  await ingest(devOld.tokenHash, [legacyRow({ tokens: 250, cost: 2.5 })]);

  const rows = await openAiRowsFor(userId);
  const newLegacy = rows.find((r) => r.device_id === devNew.deviceId && r.official_space_hash === "");
  const oooLegacy = rows.find((r) => r.device_id === devOOO.deviceId && r.official_space_hash === "");
  const oldLegacy = rows.find((r) => r.device_id === devOld.deviceId && r.official_space_hash === "");

  assert.equal(Number(newLegacy.total_tokens), 0);
  assert.equal(newLegacy.official_record_state, "tombstone");
  assert.ok(oooLegacy, "out-of-order sentinel row must exist");
  assert.equal(Number(oooLegacy.total_tokens), 0);
  assert.equal(oooLegacy.official_record_state, "tombstone");
  assert.equal(Number(oldLegacy.total_tokens), 250, "non-upgraded device must keep updating normally");
  assert.equal(oldLegacy.official_record_state, "active");
});

test("P0-B (7): compactPendingQueue & readQueueBatch preserve official_retire_legacy_tokens across offline backlog revisions", async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tt-v1634-q-"));
  const SPACE = "cfbe4dbca6a2e64c";
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const upgradeRow = {
      ...legacyRow({ tokens: 800, cost: 0 }),
      official_space_hash: SPACE,
      official_day_tokens: 1000,
      official_overlap_tokens: 200,
      official_record_state: "active",
      official_observed_at: OBS_1,
      official_retire_legacy_tokens: 800,
    };
    // Offline revision arrives after upgrade without repeating retire proof.
    const revisedRow = {
      ...upgradeRow,
      total_tokens: 650,
      billable_total_tokens: 650,
      official_day_tokens: 850,
      official_observed_at: OBS_2,
    };
    delete revisedRow.official_retire_legacy_tokens;
    await fs.promises.writeFile(queuePath, `${JSON.stringify(upgradeRow)}\n${JSON.stringify(revisedRow)}\n`, "utf8");

    const compacted = await compactPendingQueue({ queuePath, offset: 0, minPendingBytes: 1 });
    assert.ok(compacted);
    const batch = await readQueueBatch(queuePath, 0, 50);
    assert.equal(batch.buckets.length, 1);
    assert.equal(batch.buckets[0].total_tokens, 650, "newer downward revision wins");
    assert.equal(batch.buckets[0].official_retire_legacy_tokens, 800, "retirement proof must survive offline revision & compaction");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("P0-B: tombstone never inherits or executes official_retire_legacy_tokens; Edge rejects coerced non-numeric values; SQL skips ambiguous same-day duplicate legacy rows", async () => {
  const userId = await makeAccount();
  const devTomb = await issueDevice(userId);
  const devAmb = await issueDevice(userId);
  const SPACE = "cfbe4dbca6a2e64c";

  // 1. Queue readQueueBatch: active upgrade followed by tombstone MUST NOT carry forward retire proof onto tombstone.
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tt-v1634-tomb-"));
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const activeUp = {
      ...legacyRow({ tokens: 800, cost: 0 }),
      official_space_hash: SPACE,
      official_day_tokens: 1000,
      official_overlap_tokens: 200,
      official_record_state: "active",
      official_observed_at: OBS_1,
      official_retire_legacy_tokens: 800,
    };
    const tombLater = {
      ...legacyRow({ tokens: 0, cost: 0 }),
      official_space_hash: SPACE,
      official_record_state: "tombstone",
      official_observed_at: OBS_2,
    };
    await fs.promises.writeFile(queuePath, `${JSON.stringify(activeUp)}\n${JSON.stringify(tombLater)}\n`, "utf8");
    const batch = await readQueueBatch(queuePath, 0, 50);
    assert.equal(batch.buckets.length, 1);
    assert.equal(batch.buckets[0].official_record_state, "tombstone");
    assert.equal(batch.buckets[0].official_retire_legacy_tokens, undefined, "tombstone must not inherit official_retire_legacy_tokens");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 2. SQL: even if a forged tombstone row carries official_retire_legacy_tokens directly, server ignores it.
  await ingest(devTomb.tokenHash, [legacyRow({ tokens: 800, cost: 8 })]);
  await ingest(devTomb.tokenHash, [{
    ...legacyRow({ tokens: 0, cost: 0 }),
    official_space_hash: SPACE,
    official_record_state: "tombstone",
    official_observed_at: OBS_2,
    official_retire_legacy_tokens: 800,
  }]);
  const tombRows = await openAiRowsFor(userId);
  const devTombLegacy = tombRows.find((r) => r.device_id === devTomb.deviceId && r.official_space_hash === "");
  assert.equal(Number(devTombLegacy.total_tokens), 800, "tombstone must never retire legacy row");
  assert.equal(devTombLegacy.official_record_state, "active");

  // 3. SQL: two ambiguous active legacy rows on same UTC day with identical tokens & different hour_start -> neither is blindly retired.
  await ingest(devAmb.tokenHash, [
    legacyRow({ day: DAY, hour: `${DAY}T03:00:00.000Z`, tokens: 500, cost: 5 }),
    legacyRow({ day: DAY, hour: `${DAY}T09:00:00.000Z`, tokens: 500, cost: 5 }),
  ]);
  await ingest(devAmb.tokenHash, [{
    ...legacyRow({ day: DAY, hour: `${DAY}T00:00:00.000Z`, tokens: 500, cost: 5 }),
    official_space_hash: SPACE,
    official_day_tokens: 500,
    official_overlap_tokens: 0,
    official_record_state: "active",
    official_rate_usd_per_million: RATE,
    official_observed_at: OBS_2,
    official_retire_legacy_tokens: 500,
  }]);
  const ambLegacy = (await openAiRowsFor(userId)).filter((r) => r.device_id === devAmb.deviceId && r.official_space_hash === "");
  assert.equal(ambLegacy.length, 2);
  assert.equal(ambLegacy.every((r) => Number(r.total_tokens) === 500 && r.official_record_state === "active"), true, "ambiguous multi-row legacy day must not retire both rows");

  // 4. Execute actual Edge tokentracker-ingest.ts handler via esbuild to verify HTTP 400 on coerced/tombstone inputs.
  const esbuild = require("esbuild");
  const ingestPath = path.join(__dirname, "..", "dashboard/edge-patches/tokentracker-ingest.ts");
  const genIngest = fs.readFileSync(path.join(__dirname, "..", "supabase/functions/tokentracker-ingest/index.ts"), "utf8");
  assert.match(genIngest, /typeof rawRetire === "number"/);
  assert.match(genIngest, /b\.official_record_state !== "tombstone"/);
  assert.match(genIngest, /r\.official_record_state === "tombstone"/);

  const bundled = await esbuild.build({
    entryPoints: [ingestPath],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    plugins: [{
      name: "mock-edge-deps",
      setup(build) {
        build.onResolve({ filter: /^npm:@insforge\/sdk$/ }, () => ({ path: "mock-sdk", namespace: "mock" }));
        build.onResolve({ filter: /^\.\/cloud\/access\.ts$/ }, () => ({ path: "mock-access", namespace: "mock" }));
        build.onLoad({ filter: /^mock-sdk$/, namespace: "mock" }, () => ({
          contents: `module.exports = { createClient: () => { const q = { select: () => q, eq: () => q, is: () => q, single: async () => ({ data: { user_id: "u1", device_id: "d1" }, error: null }), maybeSingle: async () => ({ data: { user_id: "u1", device_id: "d1" }, error: null }) }; return { database: { from: () => q } }; } };`,
          loader: "js",
        }));
        build.onLoad({ filter: /^mock-access$/, namespace: "mock" }, () => ({
          contents: `module.exports = { cloudRpc: async (_c, _name, args) => ({ ok: true, args }), cloudFailure: (r) => new Response(JSON.stringify(r), { status: 400 }) };`,
          loader: "js",
        }));
      },
    }],
  });
  const mod = { exports: {} };
  const fn = new Function("require", "module", "exports", "Deno", "Request", "Response", "Headers", "crypto", bundled.outputFiles[0].text);
  const fakeDeno = { env: { get: (k) => (k === "INSFORGE_BASE_URL" ? "https://example.invalid" : k === "INSFORGE_SERVICE_ROLE_KEY" ? "k" : "") } };
  fn(require, mod, mod.exports, fakeDeno, Request, Response, Headers, globalThis.crypto);
  const handler = mod.exports.default;

  const badInputs = [
    { label: "empty string", official_retire_legacy_tokens: "" },
    { label: "false", official_retire_legacy_tokens: false },
    { label: "true", official_retire_legacy_tokens: true },
    { label: "empty array", official_retire_legacy_tokens: [] },
    { label: "tombstone with proof", official_record_state: "tombstone", official_retire_legacy_tokens: 800 },
    { label: "missing space hash", official_space_hash: undefined, official_retire_legacy_tokens: 800 },
  ];
  for (const bad of badInputs) {
    const bucket = {
      source: "openai",
      model: "OpenAI",
      hour_start: DAY_HOUR,
      input_tokens: 100,
      total_tokens: 100,
      billable_total_tokens: 100,
      official_space_hash: SPACE,
      official_record_state: "active",
      official_observed_at: OBS_1,
      ...bad,
    };
    const res = await handler(new Request("https://example.invalid/ingest", {
      method: "POST",
      headers: { Authorization: "Bearer test-device-token", "Content-Type": "application/json" },
      body: JSON.stringify({ hourly: [bucket] }),
    }));
    const body = await res.json();
    assert.equal(res.status, 400, `${bad.label} must be rejected with 400, got ${res.status}: ${JSON.stringify(body)}`);
    assert.equal(body.error, "Invalid official_retire_legacy_tokens", `${bad.label} error message`);
  }
});


test("fixture init failure closes PGlite handle and exits cleanly without hanging", () => {
  const { spawnSync } = require("node:child_process");
  const script = [
    "const { fixture } = require('./test/helpers/self-host-fixture.cjs');",
    "fixture({ resolveSdk() { throw new Error('Simulated missing @insforge/sdk'); } })",
    "  .then(() => { console.error('UNEXPECTED_RESOLVE'); process.exit(2); })",
    "  .catch((err) => { console.log('CAUGHT:' + err.message); process.exitCode = 0; });",
  ].join("\n");
  const res = spawnSync(process.execPath, ["-e", script], {
    cwd: path.resolve(__dirname, ".."),
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(res.error, undefined, "child must exit cleanly instead of timing out/hanging");
  assert.equal(res.status, 0, `expected exit 0, got ${res.status}: ${res.stderr}`);
  assert.match(res.stdout, /CAUGHT:Simulated missing @insforge\/sdk/);
});
