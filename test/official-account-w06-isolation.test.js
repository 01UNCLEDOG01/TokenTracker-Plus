'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { OfficialAccountSyncService } = require('../src/lib/official-account/sync-service');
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

function makeReq({ method = 'GET', urlObj, headers = {}, body } = {}) {
  const base = Readable.from(body != null ? [Buffer.from(body)] : []);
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
  await handler(makeReq({ method: 'GET', urlObj: url, headers: { origin: 'http://127.0.0.1:7680' } }), res, url);
  return res;
}

test('W06-F: official account activity never changes existing usage summary, queue file or home total', async () => {
  const dir = makeTempDir('tt-oai-w06-isolation-official-');
  const trackerDir = makeTempDir('tt-oai-w06-isolation-tracker-');
  try {
    const queuePath = path.join(trackerDir, 'queue.jsonl');
    const fake = createFakeSpawn({
      accountResponse: syntheticAccountRead({ planType: 'plus' }),
      usageResponse: syntheticUsage({
        dates: [
          ['2026-01-01', 1000],
          ['2026-01-02', 2500]
        ]
      })
    });
    const service = new OfficialAccountSyncService({
      dataDir: path.join(trackerDir, 'official-account'),
      spawnImpl: fake.spawnImpl,
      discoverBinaryImpl: () => discovery(),
      retryOptions: { maxAttempts: 1, baseMs: 0, capMs: 0 },
      sleep: async () => {}
    });
    const handler = createLocalApiHandler({
      queuePath,
      trackerDataDir: trackerDir,
      officialAccountService: service
    });
    const summaryUrl = new URL('http://127.0.0.1:7680/functions/tokentracker-usage-summary?from=2026-01-01&to=2026-01-02&tz=UTC');
    const before = await call(handler, summaryUrl);
    assert.equal(before.statusCode, 200);
    const beforeBody = before.body();
    assert.equal(beforeBody.totals.total_tokens, 0);
    assert.equal(fs.existsSync(queuePath), false, 'no production queue file existed before');

    service.enable();
    const syncResult = await service.syncNow({ reason: 'manual' });
    assert.equal(syncResult.ok, true);
    const official = service.getDashboardPayload();
    assert.equal(official.current.summary.lifetime_tokens, '3500');
    assert.equal(official.isolation.included_in_home_total, false);

    const after = await call(handler, summaryUrl);
    assert.equal(after.statusCode, 200);
    const afterBody = after.body();
    assert.equal(afterBody.totals.total_tokens, 0, 'official lifetime tokens must not enter existing usage summary');
    assert.equal(afterBody.totals.conversation_count, 0);
    assert.deepEqual(afterBody, beforeBody);
    assert.equal(fs.existsSync(queuePath), false, 'official sync must not create or write the existing queue store');

    // The official ledger is in its own subdirectory and has no cross-references
    // to tracker queue data.
    assert.equal(fs.existsSync(path.join(trackerDir, 'official-account', 'snapshots')), true);
    const officialFiles = fs.readdirSync(path.join(trackerDir, 'official-account'));
    assert.equal(officialFiles.includes('queue.jsonl'), false);
    service.stop();
  } finally {
    rmTempDir(dir);
    rmTempDir(trackerDir);
  }
});

test('W06-F: existing production stats files are untouched by the official account module', () => {
  const root = path.resolve(__dirname, '..');
  const officialDir = path.join(root, 'src/lib/official-account');
  const files = fs.readdirSync(officialDir).filter((f) => f.endsWith('.js'));
  for (const file of files) {
    const text = fs.readFileSync(path.join(officialDir, file), 'utf8');
    const forbidden = [
      /require\(['"](?:\.\.\/)+(?:queue|local-api|stats|pricing|achievements|leaderboard)/,
      /queue\.jsonl/,
      /tokentracker-usage-summary/,
      /achievements\.json/
    ];
    for (const re of forbidden) {
      assert.equal(re.test(text), false, `${file} must not reference existing stats/production data (${re})`);
    }
  }
  // New service is wired only in the local server entry, not in installers or
  // background entry points. TT-OAI-V5 (owner ruling 2026-12-20) additionally
  // wires it into the sync CLI so the OpenAI supplement is uploaded as an
  // ordinary cloud row: OpenAI now counts in the full site total, while the
  // local dashboard isolation payload keeps `included_in_home_total = false`
  // and never writes the tracker queue.
  const srcRoot = path.join(root, 'src');
  const references = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) {
        const text = fs.readFileSync(full, 'utf8');
        if (/OfficialAccountSyncService/.test(text)) references.push(path.relative(root, full).replace(/\\/g, '/'));
      }
    }
  };
  walk(srcRoot);
  assert.deepEqual(references.sort(), ['src/commands/serve.js', 'src/commands/sync.js', 'src/commands/wrapped.js', 'src/lib/official-account/sync-service.js']);
});