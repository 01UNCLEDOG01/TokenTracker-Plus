'use strict';

/**
 * TT-OAI-V4 W07 (P0 全局统计口径统一): one total, every view.
 *
 * The 2026-12-19 整改令 forbids the state where the home hero includes the
 * official supplement while the day/week/month tabs, the daily detail, the
 * tool shares and the leaderboard still divide local-only numbers. This test
 * pins cross-view agreement on a synthetic machine whose official ledger is
 * larger than what it scanned locally.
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
    selected: { path: 'C:/synthetic/codex.exe', kind: 'npm-cli', version: '0.165.0', source: 'synthetic-fixture' }
  };
}

function makeReq({ urlObj } = {}) {
  const base = Readable.from([]);
  base.method = 'GET';
  base.url = urlObj.pathname + urlObj.search;
  base.headers = { host: 'localhost', origin: 'http://127.0.0.1:7680' };
  return base;
}

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    chunks: [],
    setHeader(k, v) { this.headers[k] = v; },
    writeHead(code, headers) { this.statusCode = code; if (headers) Object.assign(this.headers, headers); },
    end(body) { if (body) this.chunks.push(Buffer.isBuffer(body) ? body : Buffer.from(String(body))); },
    write(chunk) { if (chunk) this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); },
    body() {
      const raw = Buffer.concat(this.chunks).toString('utf8');
      return raw ? JSON.parse(raw) : null;
    }
  };
}

async function call(handler, pathWithQuery) {
  const url = new URL(`http://127.0.0.1:7680${pathWithQuery}`);
  const res = makeRes();
  await handler(makeReq({ urlObj: url }), res, url);
  return res.body();
}

function writeQueue(filePath) {
  fs.writeFileSync(filePath, [
    JSON.stringify({ source: 'codex', hour_start: '2026-01-01T02:00:00.000Z', model: 'gpt-6', total_tokens: 1000 }),
    JSON.stringify({ source: 'cursor', hour_start: '2026-01-02T02:00:00.000Z', model: 'cursor-small', total_tokens: 500 })
  ].join('\n'));
}

async function boot() {
  const trackerDir = makeTempDir('tt-oai-v4-unified-');
  const queuePath = path.join(trackerDir, 'queue.jsonl');
  writeQueue(queuePath);
  const fake = createFakeSpawn({
    accountResponse: syntheticAccountRead({ planType: 'plus' }),
    usageResponse: syntheticUsage({ dates: [['2026-01-01', 1000], ['2026-01-02', 2500]] })
  });
  const service = new OfficialAccountSyncService({
    dataDir: path.join(trackerDir, 'official-account'),
    spawnImpl: fake.spawnImpl,
    discoverBinaryImpl: () => discovery(),
    retryOptions: { maxAttempts: 1, baseMs: 0, capMs: 0 },
    sleep: async () => {},
    localFusionRowsProvider: createLocalLedgerFusionRowsProvider(queuePath)
  });
  service.enable();
  const sync = await service.syncNow({ reason: 'manual', forceDiscovery: true });
  assert.equal(sync.ok, true, JSON.stringify(sync));
  const handler = createLocalApiHandler({ queuePath, trackerDataDir: trackerDir, officialAccountService: service });
  return { trackerDir, queuePath, service, handler };
}

const TZ = '&tz=UTC';

test('summary, daily, monthly, tool shares and leaderboard report one total', async () => {
  const { trackerDir, service, handler } = await boot();
  try {
    // Local 1,500 · official day-1 1,000 (all covered by local codex → 0) ·
    // official day-2 2,500 (no local codex that day → 2,500 supplement).
    const summary = await call(handler, `/functions/tokentracker-usage-summary?from=2026-01-01&to=2026-01-02${TZ}`);
    assert.equal(summary.totals.local_total_tokens, 1500);
    assert.equal(summary.totals.official_supplement_tokens, 2500);
    assert.equal(summary.totals.total_tokens, 4000);
    assert.equal(summary.totals.billable_total_tokens, 4000);

    // The daily rows must add up to the same total, and the day that only the
    // official ledger knows about must be the day that carries the residual.
    const daily = await call(handler, `/functions/tokentracker-usage-daily?from=2026-01-01&to=2026-01-02${TZ}`);
    const dailySum = daily.data.reduce((sum, row) => sum + row.total_tokens, 0);
    assert.equal(dailySum, 4000);
    assert.equal(daily.data.find((r) => r.day === '2026-01-01').total_tokens, 1000);
    assert.equal(daily.data.find((r) => r.day === '2026-01-02').total_tokens, 3000);
    assert.equal(daily.official_supplement.tokens, 2500);

    // Single-day tab (the "today"/"yesterday" case): day-2 alone is 3,000.
    const day2 = await call(handler, `/functions/tokentracker-usage-summary?from=2026-01-02&to=2026-01-02${TZ}`);
    assert.equal(day2.totals.total_tokens, 3000);
    assert.equal(day2.totals.official_supplement_tokens, 2500);

    // Month tab.
    const month = await call(handler, `/functions/tokentracker-usage-summary?from=2026-01-01&to=2026-01-31${TZ}`);
    assert.equal(month.totals.total_tokens, 4000);
    const monthly = await call(handler, `/functions/tokentracker-usage-monthly?from=2026-01-01&to=2026-01-31${TZ}`);
    assert.equal(monthly.data.length, 1);
    assert.equal(monthly.data[0].total_tokens, 4000);
    assert.equal(monthly.data[0].official_supplement_tokens, 2500);

    // A range that excludes the official-only day must not inherit it.
    const jan1 = await call(handler, `/functions/tokentracker-usage-summary?from=2026-01-01&to=2026-01-01${TZ}`);
    assert.equal(jan1.totals.total_tokens, 1000);
    assert.equal(jan1.totals.official_supplement_tokens, undefined);

    // Tool shares: the CODEX bucket carries local + supplement, everything else
    // keeps its own absolute number, and no model row is invented.
    const breakdown = await call(handler, `/functions/tokentracker-usage-model-breakdown?from=2026-01-01&to=2026-01-02${TZ}`);
    const sumSources = breakdown.sources.reduce((sum, s) => sum + Number(s.totals.total_tokens || 0), 0);
    assert.equal(sumSources, 4000);
    const codex = breakdown.sources.find((s) => s.source === 'codex');
    const cursor = breakdown.sources.find((s) => s.source === 'cursor');
    assert.equal(codex.totals.total_tokens, 3500);
    assert.equal(codex.totals.official_supplement_tokens, 2500);
    assert.equal(cursor.totals.total_tokens, 500);
    assert.equal(breakdown.official_supplement.tokens, 2500);
    assert.equal(breakdown.official_supplement.tool, 'codex');

    // Leaderboard (all-time window): ranked on the same total, and the CODEX
    // column (`gpt_tokens`) carries local 1,000 + supplement 2,500. The
    // absolute total is not asserted here because this endpoint also folds in
    // this machine's Qoder-CN estimates, which are unrelated to the fixture.
    const board = await call(handler, `/functions/tokentracker-leaderboard?period=all`);
    assert.ok(board.me, JSON.stringify(board));
    assert.equal(board.me.gpt_tokens, 3500);
    assert.equal(board.me.cursor_tokens, 500);
    assert.ok(board.me.total_tokens >= 4000, `total ${board.me.total_tokens}`);

    // Heatmap: the supplemental day is a usage day, not an empty square.
    const heatmap = await call(handler, `/functions/tokentracker-usage-heatmap?weeks=60`);
    const cells = heatmap.weeks.flat();
    const jan2Cell = cells.find((c) => c.day === '2026-01-02');
    assert.equal(jan2Cell.billable_total_tokens, 3000);
    assert.equal(jan2Cell.official_supplement_tokens, 2500);
    // The day's tooltip has to name the supplement too: it is normal usage, not
    // a number that only lives in the CODEX card.
    assert.equal(Number(jan2Cell.models?.official_supplement), 2500);

    // Everything fingerprint-identical on a second read (no double counting).
    const again = await call(handler, `/functions/tokentracker-usage-summary?from=2026-01-01&to=2026-01-02${TZ}`);
    assert.deepEqual(again, summary);
    const dailyAgain = await call(handler, `/functions/tokentracker-usage-daily?from=2026-01-01&to=2026-01-02${TZ}`);
    assert.deepEqual(dailyAgain, daily);
  } finally {
    service.stop();
    rmTempDir(trackerDir);
  }
});

test('without an official service every view stays local-only', async () => {
  const trackerDir = makeTempDir('tt-oai-v4-unified-none-');
  try {
    const queuePath = path.join(trackerDir, 'queue.jsonl');
    writeQueue(queuePath);
    const handler = createLocalApiHandler({ queuePath, trackerDataDir: trackerDir });
    const summary = await call(handler, `/functions/tokentracker-usage-summary?from=2026-01-01&to=2026-01-02${TZ}`);
    assert.equal(summary.totals.total_tokens, 1500);
    assert.equal(summary.official_supplement, undefined);
    const daily = await call(handler, `/functions/tokentracker-usage-daily?from=2026-01-01&to=2026-01-02${TZ}`);
    assert.equal(daily.official_supplement, undefined);
    assert.equal(daily.data.reduce((sum, row) => sum + row.total_tokens, 0), 1500);
    const breakdown = await call(handler, `/functions/tokentracker-usage-model-breakdown?from=2026-01-01&to=2026-01-02${TZ}`);
    assert.equal(breakdown.sources.reduce((sum, s) => sum + Number(s.totals.total_tokens || 0), 0), 1500);
    assert.equal(breakdown.sources.find((s) => s.source === 'codex').totals.official_supplement_tokens, undefined);
  } finally {
    rmTempDir(trackerDir);
  }
});
