'use strict';

/**
 * TT-OAI-V4 W02: the official supplement is the only derived amount that may
 * enter the cumulative home total.
 *
 * What must hold:
 *   - the total grows by exactly the official-only residual (official day minus
 *     the local Codex usage on that same day);
 *   - repeated reads and repeated official syncs never add it twice;
 *   - the hero reads `billable_total_tokens`, so the supplement moves that
 *     counter too — otherwise the number on screen would stay local-only;
 *   - nothing else is invented: cost, conversation counts, input/output split
 *     and session rows stay pure local evidence, while dated daily rows carry
 *     the supplement so the day/week/month tabs agree with the hero (W07);
 *   - a missing/unavailable supplement leaves the response untouched.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { OfficialAccountSyncService } = require('../src/lib/official-account/sync-service');
const { createLocalLedgerFusionRowsProvider } = require('../src/lib/official-account/fusion-input');
const { createLocalApiHandler } = require('../src/lib/local-api');
const {
  makeTempDir,
  rmTempDir,
  createFakeSpawn,
  syntheticAccountRead,
  syntheticUsage
} = require('./helpers/official-account-fixtures');

function discovery() {
  return {
    platform: process.platform,
    preference: 'auto',
    found: true,
    candidates: [],
    selected: {
      path: 'C:/synthetic/codex.exe',
      kind: 'npm-cli',
      version: '0.165.0',
      source: 'synthetic-fixture'
    }
  };
}

function makeReq({ method = 'GET', urlObj, headers = {} } = {}) {
  const base = Readable.from([]);
  base.method = method;
  base.url = urlObj.pathname + urlObj.search;
  base.headers = { host: 'localhost', ...headers };
  return base;
}

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    chunks: [],
    setHeader(k, v) { this.headers[k] = v; },
    writeHead(code, headers) {
      this.statusCode = code;
      if (headers) Object.assign(this.headers, headers);
    },
    end(body) {
      if (body) this.chunks.push(Buffer.isBuffer(body) ? body : Buffer.from(String(body)));
    },
    write(chunk) {
      if (chunk) this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    },
    body() {
      const raw = Buffer.concat(this.chunks).toString('utf8');
      return raw ? JSON.parse(raw) : null;
    }
  };
}

async function call(handler, url) {
  const res = makeRes();
  await handler(makeReq({ urlObj: url, headers: { origin: 'http://127.0.0.1:7680' } }), res, url);
  return res.body();
}

function writeQueue(filePath) {
  fs.writeFileSync(filePath, [
    JSON.stringify({ source: 'codex', hour_start: '2026-01-01T02:00:00.000Z', total_tokens: 1000 }),
    JSON.stringify({ source: 'cursor', hour_start: '2026-01-02T02:00:00.000Z', total_tokens: 500 })
  ].join('\n'));
}

function makeService({ dataDir, queuePath }) {
  const fake = createFakeSpawn({
    accountResponse: syntheticAccountRead({ planType: 'plus' }),
    usageResponse: syntheticUsage({ dates: [['2026-01-01', 1000], ['2026-01-02', 2500]] })
  });
  return new OfficialAccountSyncService({
    dataDir,
    spawnImpl: fake.spawnImpl,
    discoverBinaryImpl: () => discovery(),
    retryOptions: { maxAttempts: 1, baseMs: 0, capMs: 0 },
    sleep: async () => {},
    localFusionRowsProvider: createLocalLedgerFusionRowsProvider(queuePath)
  });
}

test('W02: official supplement enters the cumulative total exactly once', async () => {
  const trackerDir = makeTempDir('tt-oai-v4-home-');
  try {
    const queuePath = path.join(trackerDir, 'queue.jsonl');
    writeQueue(queuePath);
    const dataDir = path.join(trackerDir, 'official-account');
    const service = makeService({ dataDir, queuePath });
    service.enable();
    const sync = await service.syncNow({ reason: 'manual', forceDiscovery: true });
    assert.equal(sync.ok, true, JSON.stringify(sync));

    const handler = createLocalApiHandler({ queuePath, trackerDataDir: trackerDir, officialAccountService: service });
    const url = new URL('http://127.0.0.1:7680/functions/tokentracker-usage-summary?from=2026-01-01&to=2026-01-02&tz=UTC');

    const first = await call(handler, url);
    // Local: 1000 (codex) + 500 (cursor). Official: day1 1000 (fully covered by
    // local codex → 0), day2 2500 with no local codex that day → 2500.
    assert.equal(first.totals.local_total_tokens, 1500);
    assert.equal(first.totals.official_supplement_tokens, 2500);
    assert.equal(first.totals.total_tokens, 4000);
    // The dashboard hero prints billable tokens, so the same amount must land
    // there or the visible total would silently exclude the supplement.
    assert.equal(first.totals.billable_total_tokens, 4000);
    assert.equal(first.official_supplement.included, true);
    assert.equal(first.official_supplement.workspace_scope_key, service.getDashboardPayload().supplement.workspace_scope_key);
    assert.equal(first.official_supplement.precision.level, 'conservative');

    // The supplement is not a session, a model row, a cost or a request.
    assert.equal(first.totals.total_cost_usd, '0.000000');
    const daily = await call(handler, new URL('http://127.0.0.1:7680/functions/tokentracker-usage-daily?from=2026-01-01&to=2026-01-02&tz=UTC'));
    const dailySum = (daily.data || []).reduce((sum, row) => sum + Number(row.total_tokens || 0), 0);
    // TT-OAI-V4 W07: the daily series is now on the same 口径 as the hero — the
    // day that only the official ledger knows about is dated and counted, not
    // dropped. Its other fields stay at zero because the ledger cannot prove
    // them.
    assert.equal(dailySum, 4000, 'daily rows must agree with the summary total');
    const day2 = (daily.data || []).find((row) => row.day === '2026-01-02');
    assert.equal(day2.official_supplement_tokens, 2500);
    assert.equal(day2.total_tokens, 3000, 'local cursor row + official residual');
    assert.equal(day2.conversation_count, 0);
    assert.equal(Number(day2.total_cost_usd), 0);
    assert.equal(day2.input_tokens, 0);
    assert.equal((daily.data || []).find((row) => row.day === '2026-01-01').official_supplement_tokens, undefined);

    // Re-reading must not accumulate.
    const second = await call(handler, url);
    assert.deepEqual(second, first);

    // A second official sync must not accumulate either.
    await service.syncNow({ reason: 'manual', forceDiscovery: true });
    const third = await call(handler, url);
    assert.equal(third.totals.total_tokens, 4000);
    assert.equal(third.totals.billable_total_tokens, 4000);
    assert.equal(third.totals.official_supplement_tokens, 2500);
    service.stop();
  } finally {
    rmTempDir(trackerDir);
  }
});

test('W02: the supplement honours the requested range', async () => {
  const trackerDir = makeTempDir('tt-oai-v4-range-');
  try {
    const queuePath = path.join(trackerDir, 'queue.jsonl');
    writeQueue(queuePath);
    const dataDir = path.join(trackerDir, 'official-account');
    const service = makeService({ dataDir, queuePath });
    service.enable();
    await service.syncNow({ reason: 'manual', forceDiscovery: true });
    const handler = createLocalApiHandler({ queuePath, trackerDataDir: trackerDir, officialAccountService: service });

    const dayTwo = await call(handler, new URL('http://127.0.0.1:7680/functions/tokentracker-usage-summary?from=2026-01-02&to=2026-01-02&tz=UTC'));
    assert.equal(dayTwo.totals.local_total_tokens, 500);
    assert.equal(dayTwo.totals.official_supplement_tokens, 2500);
    assert.equal(dayTwo.totals.total_tokens, 3000);
    assert.equal(dayTwo.totals.billable_total_tokens, 3000);

    // A window entirely outside the official coverage adds nothing.
    const outside = await call(handler, new URL('http://127.0.0.1:7680/functions/tokentracker-usage-summary?from=2025-12-01&to=2025-12-02&tz=UTC'));
    assert.equal(outside.totals.total_tokens, 0);
    assert.equal(outside.totals.billable_total_tokens, 0);
    assert.equal(outside.official_supplement, undefined);
    service.stop();
  } finally {
    rmTempDir(trackerDir);
  }
});

test('W02: no local ledger means no supplement (never the whole official total)', async () => {
  const trackerDir = makeTempDir('tt-oai-v4-nolocal-');
  try {
    const queuePath = path.join(trackerDir, 'queue.jsonl');
    const dataDir = path.join(trackerDir, 'official-account');
    const fake = createFakeSpawn({
      accountResponse: syntheticAccountRead({ planType: 'plus' }),
      usageResponse: syntheticUsage({ dates: [['2026-01-01', 1000]] })
    });
    const service = new OfficialAccountSyncService({
      dataDir,
      spawnImpl: fake.spawnImpl,
      discoverBinaryImpl: () => discovery(),
      retryOptions: { maxAttempts: 1, baseMs: 0, capMs: 0 },
      sleep: async () => {}
    });
    service.enable();
    await service.syncNow({ reason: 'manual', forceDiscovery: true });
    const handler = createLocalApiHandler({ queuePath, trackerDataDir: trackerDir, officialAccountService: service });
    const body = await call(handler, new URL('http://127.0.0.1:7680/functions/tokentracker-usage-summary?from=2026-01-01&to=2026-01-01&tz=UTC'));
    assert.equal(body.totals.total_tokens, 0);
    assert.equal(body.official_supplement, undefined);
    assert.equal(body.totals.official_supplement_tokens, undefined);
    service.stop();
  } finally {
    rmTempDir(trackerDir);
  }
});
