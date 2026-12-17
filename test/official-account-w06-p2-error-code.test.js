'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { OfficialAccountSyncService, redactSyncResult } = require('../src/lib/official-account/sync-service');
const { OfficialAccountError, ERROR_CATEGORIES } = require('../src/lib/official-account/errors');
const { createLocalApiHandler } = require('../src/lib/local-api');
const {
  makeTempDir,
  rmTempDir,
  syntheticAccountRead,
  syntheticUsage
} = require('./helpers/official-account-fixtures');

function discoveryFixture() {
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
      try { return raw ? JSON.parse(raw) : null; } catch (_) { return raw; }
    }
  };
}

test('P2 redaction: whitelist preserves full structured error codes and drops arbitrary system strings', () => {
  const anchorCode = 'INSTALLATION_ANCHOR_PERSIST_FAILED';
  assert.equal(anchorCode.length, 34);

  const preserved = redactSyncResult({
    ok: false,
    error: {
      category: 'ledger_io_error',
      details: { code: anchorCode, rpcCode: -32603, exitCode: 1, exitSignal: 'SIGTERM' }
    },
    metadata: { attempts: 1 }
  });
  assert.equal(preserved.error.details.code, anchorCode, '34-char whitelisted code must not be truncated');
  assert.equal(preserved.error.details.rpcCode, -32603);
  assert.equal(preserved.error.details.exitCode, 1);
  assert.equal(preserved.error.details.exitSignal, 'SIGTERM');
  assert.equal(preserved.error.message, undefined);

  for (const code of ['LOCK_TIMEOUT', 'CONTROL_STATE_CONFLICT', 'EACCES']) {
    const out = redactSyncResult({ ok: false, error: { category: 'ledger_io_error', details: { code } } });
    assert.equal(out.error.details.code, code);
  }

  const leaked = redactSyncResult({
    ok: false,
    error: {
      category: 'unknown',
      message: 'EROFS: /home/synthetic/.codex/auth.json token=secret',
      details: {
        code: 'SECRET_CODE /home/synthetic/.codex/auth.json bearer secret-token',
        rpcCode: -32603
      }
    },
    metadata: { attempts: 1 }
  });
  assert.equal(leaked.error.details.code, undefined, 'non-whitelisted detail code must be omitted');
  assert.equal(leaked.error.details.rpcCode, -32603);
  const serialized = JSON.stringify(leaked);
  for (const forbidden of ['SECRET_CODE', 'secret-token', 'auth.json', '/home/synthetic', 'EROFS:']) {
    assert.equal(serialized.includes(forbidden), false, `redacted result leaked ${forbidden}`);
  }
});

test('P2 full chain: adapter -> sync-service -> local API returns complete redacted INSTALLATION_ANCHOR_PERSIST_FAILED', async () => {
  const dir = makeTempDir('tt-oai-p2-chain-');
  const trackerDir = makeTempDir('tt-oai-p2-chain-tracker-');
  const installationPath = path.join(dir, 'installation.json');
  try {
    const service = new OfficialAccountSyncService({
      dataDir: dir,
      discoverBinaryImpl: () => discoveryFixture(),
      clientFactory: () => ({
        readAccountAndUsage: async () => {
          // Simulate the installation anchor disappearing between sync start
          // and the snapshot commit, with the later re-persist failing.
          fs.rmSync(installationPath, { force: true });
          return {
            initialize: { userAgent: 'synthetic-codex/0.165.0' },
            account: syntheticAccountRead({ planType: 'plus' }),
            usage: syntheticUsage({
              dates: [
                ['2026-01-01', 1000],
                ['2026-01-02', 2500]
              ]
            }),
            accountConfirm: syntheticAccountRead({ planType: 'plus' })
          };
        }
      }),
      retryOptions: { maxAttempts: 1, baseMs: 0, capMs: 0 },
      sleep: async () => {}
    });
    service.enable();
    const handler = createLocalApiHandler({
      queuePath: path.join(trackerDir, 'queue.jsonl'),
      trackerDataDir: trackerDir,
      officialAccountService: service
    });
    const url = new URL('http://127.0.0.1:7680/functions/tokentracker-official-account');
    const authRes = makeRes();
    await handler(
      makeReq({ method: 'GET', urlObj: new URL('http://127.0.0.1:7680/api/local-auth') }),
      authRes,
      new URL('http://127.0.0.1:7680/api/local-auth')
    );
    const token = authRes.body().token;
    assert.ok(token);

    const originalWriteFileSync = fs.writeFileSync;
    let anchorWriteFailures = 1;
    fs.writeFileSync = function patchedWriteFileSync(target, ...args) {
      if (typeof target === 'string' && target.includes('installation.json') && anchorWriteFailures > 0) {
        anchorWriteFailures -= 1;
        const err = new Error(`EROFS: read-only file system, open '${target}' token=secret`);
        err.code = 'EROFS';
        throw err;
      }
      return originalWriteFileSync.call(fs, target, ...args);
    };
    const syncRes = makeRes();
    try {
      await handler(
        makeReq({
          method: 'POST',
          urlObj: url,
          headers: {
            'content-type': 'application/json',
            'x-tokentracker-local-auth': token,
            origin: 'http://127.0.0.1:7680'
          },
          body: JSON.stringify({ action: 'sync', forceDiscovery: true })
        }),
        syncRes,
        url
      );
    } finally {
      fs.writeFileSync = originalWriteFileSync;
    }

    assert.equal(syncRes.statusCode, 200);
    const body = syncRes.body();
    assert.equal(body.action, 'sync');
    assert.equal(body.result.ok, false);
    assert.equal(body.result.error.category, 'ledger_io_error');
    assert.equal(
      body.result.error.details.code,
      'INSTALLATION_ANCHOR_PERSIST_FAILED',
      'API must return the complete 34-character whitelisted error code'
    );
    assert.equal(body.result.error.message, undefined);
    assert.equal(body.result.error.details.code.endsWith('PERSIST_FAILED'), true);

    const serialized = JSON.stringify(body.result);
    assert.equal(serialized.includes('EROFS'), false, 'API result leaked raw OS error code/message');
    assert.equal(serialized.includes('secret'), false, 'API result leaked synthetic secret');
    assert.equal(serialized.includes('installation.json'), false, 'API result leaked internal file path');
    assert.equal(serialized.includes('Failed to persist'), false, 'API result leaked internal message');
    assert.equal(body.payload.current, null, 'failed sync must not publish a snapshot');

    const statusRes = makeRes();
    await handler(
      makeReq({
        method: 'GET',
        urlObj: url,
        headers: { origin: 'http://127.0.0.1:7680' }
      }),
      statusRes,
      url
    );
    assert.equal(statusRes.statusCode, 200);
    const status = statusRes.body();
    assert.equal(status.schema_version, 'official-account-dashboard/v1');
    assert.equal(status.current, null);
    service.stop();
  } finally {
    rmTempDir(dir);
    rmTempDir(trackerDir);
  }
});

test('P2 full chain: adapter drops arbitrary non-whitelisted detail codes before sync-service and API', async () => {
  const dir = makeTempDir('tt-oai-p2-chain-secret-');
  const trackerDir = makeTempDir('tt-oai-p2-chain-secret-tracker-');
  try {
    const service = new OfficialAccountSyncService({
      dataDir: dir,
      discoverBinaryImpl: () => discoveryFixture(),
      clientFactory: () => ({
        readAccountAndUsage: async () => {
          throw new OfficialAccountError(
            ERROR_CATEGORIES.LEDGER_IO_ERROR,
            'EROFS: /home/synthetic/.codex/auth.json token=secret',
            { code: 'SECRET_CODE /home/synthetic/.codex/auth.json bearer secret-token', rpcCode: -32603 }
          );
        }
      }),
      retryOptions: { maxAttempts: 1, baseMs: 0, capMs: 0 },
      sleep: async () => {}
    });
    service.enable();
    const handler = createLocalApiHandler({
      queuePath: path.join(trackerDir, 'queue.jsonl'),
      trackerDataDir: trackerDir,
      officialAccountService: service
    });
    const url = new URL('http://127.0.0.1:7680/functions/tokentracker-official-account');
    const authRes = makeRes();
    await handler(
      makeReq({ method: 'GET', urlObj: new URL('http://127.0.0.1:7680/api/local-auth') }),
      authRes,
      new URL('http://127.0.0.1:7680/api/local-auth')
    );
    const token = authRes.body().token;
    const syncRes = makeRes();
    await handler(
      makeReq({
        method: 'POST',
        urlObj: url,
        headers: {
          'content-type': 'application/json',
          'x-tokentracker-local-auth': token,
          origin: 'http://127.0.0.1:7680'
        },
        body: JSON.stringify({ action: 'sync', forceDiscovery: true })
      }),
      syncRes,
      url
    );
    assert.equal(syncRes.statusCode, 200);
    const body = syncRes.body();
    assert.equal(body.result.ok, false);
    assert.equal(body.result.error.category, 'ledger_io_error');
    assert.equal(body.result.error.details.rpcCode, -32603);
    assert.equal(body.result.error.details.code, undefined);
    const serialized = JSON.stringify(body.result);
    for (const forbidden of ['SECRET_CODE', 'secret-token', 'auth.json', '/home/synthetic', 'EROFS']) {
      assert.equal(serialized.includes(forbidden), false, `API result leaked ${forbidden}`);
    }
    service.stop();
  } finally {
    rmTempDir(dir);
    rmTempDir(trackerDir);
  }
});