'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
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

function discoveryFixture(overrides = {}) {
  return {
    platform: process.platform,
    preference: overrides.preference || 'auto',
    found: overrides.found !== false,
    candidates: overrides.candidates || [],
    selected: overrides.found === false
      ? null
      : {
          path: 'C:/synthetic/codex.exe',
          kind: 'npm-cli',
          version: '0.165.0',
          source: 'synthetic-fixture'
        }
  };
}

function createService(dir, spawnOptions = {}, extra = {}) {
  const fake = createFakeSpawn(spawnOptions);
  let discoveryCalls = 0;
  let lastDiscoveryOpts = null;
  const service = new OfficialAccountSyncService({
    dataDir: dir,
    spawnImpl: fake.spawnImpl,
    discoverBinaryImpl: (opts) => {
      discoveryCalls += 1;
      lastDiscoveryOpts = opts;
      const result = typeof extra.discover === 'function'
        ? extra.discover(opts)
        : discoveryFixture(opts || {});
      return result;
    },
    retryOptions: { maxAttempts: 1, baseMs: 0, capMs: 0 },
    sleep: async () => {},
    ...extra,
    // Ensure explicit extra.discover isn't passed as unknown constructor option.
    ...(Object.prototype.hasOwnProperty.call(extra, 'discover') ? { discoverBinaryImpl: (opts) => {
      discoveryCalls += 1;
      lastDiscoveryOpts = opts;
      return extra.discover(opts);
    } } : {})
  });
  return {
    service,
    fake,
    getDiscoveryCalls: () => discoveryCalls,
    getLastDiscoveryOpts: () => lastDiscoveryOpts
  };
}

test('W06 service: default is disabled, no spawn and no timer until explicit authorization', async () => {
  const dir = makeTempDir('tt-oai-w06-svc-disabled-');
  try {
    const { service, fake } = createService(dir);
    assert.equal(service.isEnabled(), false);
    const before = service.getDashboardPayload();
    assert.equal(before.service.enabled, false);
    assert.equal(before.current, null);
    assert.equal(before.isolation.independent_from_codex_tool_ledger, true);
    assert.equal(before.isolation.included_in_home_total, false);
    assert.equal(fake.state.spawnCalls.length, 0, 'constructing/reading status must never spawn Codex');
    const result = await service.syncNow({ reason: 'manual' });
    assert.equal(result.ok, false);
    assert.equal(result.error.category, 'disabled');
    assert.equal(fake.state.spawnCalls.length, 0, 'disabled sync must not spawn Codex');
    service.enable();
    assert.equal(service.isEnabled(), true);
    assert.equal(fake.state.spawnCalls.length, 0, 'enabling alone does not spawn before sync');
    assert.equal(service.getDashboardPayload().current, null, 'no production writes before first sync');
    service.stop();
  } finally {
    rmTempDir(dir);
  }
});

test('W06 service: enable + manual sync reads synthetic official data into an isolated dataDir', async () => {
  const dir = makeTempDir('tt-oai-w06-svc-sync-');
  try {
    const { service, fake } = createService(dir, {
      accountResponse: syntheticAccountRead({ planType: 'plus' }),
      usageResponse: syntheticUsage({
        dates: [
          ['2026-01-01', 1000],
          ['2026-01-02', 2500]
        ]
      })
    });
    service.enable();
    const result = await service.syncNow({ reason: 'manual', forceDiscovery: true });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(fake.state.spawnCalls.length, 1);
    assert.equal(fake.state.spawnCalls[0].args.join(' '), 'app-server --stdio');
    assert.equal(fake.state.children[0].killed || fake.state.children[0].exitCode !== null, true);
    const payload = service.getDashboardPayload();
    assert.equal(payload.service.enabled, true);
    assert.ok(payload.current);
    assert.equal(payload.current.summary.lifetime_tokens, '3500');
    assert.equal(payload.current.summary.peak_daily_tokens, '2500');
    assert.equal(payload.current.summary.longest_running_turn_sec, '3600');
    assert.equal(payload.current.summary.current_streak_days, '2');
    assert.equal(payload.current.summary.longest_streak_days, '5');
    assert.equal(payload.current.daily.length, 2);
    assert.deepEqual(payload.current.daily.map((d) => d.date), ['2026-01-01', '2026-01-02']);
    assert.equal(payload.current.daily[0].tokens, '1000');
    assert.equal(payload.current.account.plan_type, 'plus');
    assert.equal(payload.current.account.plan_label, 'Plus');
    assert.equal(payload.current.source.id, 'openai-codex-app-server');
    assert.equal(payload.current.identity.merge_eligible, false);
    assert.equal(payload.current.identity.identity_stability, 'unverified');
    assert.equal(payload.current.revision.history_window_guaranteed, false);
    assert.equal(payload.workspaces.length, 1);
    const serialized = JSON.stringify(payload);
    assert.equal(serialized.includes('acct_synthetic_alpha'), false, 'raw official account id must not be exposed');
    assert.equal(serialized.includes('synthetic@example.invalid'), false, 'email must not be exposed');
    assert.equal(serialized.includes('C:/synthetic/codex.exe'), false, 'absolute binary path must not be exposed');
    assert.equal(serialized.includes('auth.json'), false);
    // Only the dedicated dataDir receives files.
    const files = fs.readdirSync(dir);
    assert.ok(files.includes('state.json'));
    assert.ok(files.includes('controls.json'));
    assert.ok(files.includes('snapshots'));
    assert.equal(files.includes('queue.jsonl'), false);
    service.stop();
  } finally {
    rmTempDir(dir);
  }
});

test('W06 service: auto sync timer is low-frequency, bounded and backs off on failure', async () => {
  const dir = makeTempDir('tt-oai-w06-svc-timer-');
  try {
    const scheduled = [];
    const timers = {
      setTimeout(fn, ms) {
        const handle = { fn, ms, cleared: false, unrefed: false, unref() { this.unrefed = true; } };
        scheduled.push(handle);
        return handle;
      },
      clearTimeout(handle) {
        if (handle) handle.cleared = true;
      }
    };
    const { service, fake } = createService(dir, {
      usageError: { code: -32000, message: 'rate limited' }
    }, {
      timers,
      autoSyncIntervalMs: 1000,
      autoStartDelayMs: 10
    });
    service.enable();
    service.start();
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].ms, 10);
    assert.equal(scheduled[0].unrefed, true, 'background timer must not keep process alive on its own');
    scheduled[0].fn();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(fake.state.spawnCalls.length, 1);
    const payload = service.getDashboardPayload();
    assert.equal(payload.service.last_error_category, 'rate_limited');
    assert.equal(payload.service.consecutive_failures, 1);
    assert.equal(payload.service.auto_sync.next_at !== null, true);
    assert.equal(payload.service.auto_sync.backoff_ms, 2000, 'first failure backs off 2x interval');
    assert.equal(scheduled.length, 2);
    assert.equal(scheduled[1].ms, 2000);
    assert.equal(scheduled[1].cleared, false);
    assert.equal(scheduled[1].unrefed, true);
    service.disable();
    assert.equal(scheduled[scheduled.length - 1].cleared, true);
    service.stop();
  } finally {
    rmTempDir(dir);
  }
});

test('W06 service: daily automatic sync survives restart and leaves manual refresh available', async (t) => {
  const dir = makeTempDir('tt-oai-w06-svc-daily-');
  try {
    const dayMs = 24 * 60 * 60 * 1000;
    const hourMs = 60 * 60 * 1000;
    const nowMs = Date.now();
    const scheduled = [];
    const timers = {
      setTimeout(fn, ms) {
        const handle = { fn, ms };
        scheduled.push(handle);
        return handle;
      },
      clearTimeout() {}
    };
    const { service: previous } = createService(dir);
    previous.enable();
    previous.ledger.markAttempt({ ok: false, errorCategory: 'timeout', at: new Date(nowMs - hourMs) });
    previous.stop();

    const { service, fake } = createService(dir, {}, { timers });
    const clock = t.mock.method(Date, 'now', () => nowMs);
    service.start();
    clock.mock.restore();
    assert.equal(fake.state.spawnCalls.length, 0);
    assert.equal(scheduled[0].ms, dayMs - hourMs);
    assert.equal(service.getDashboardPayload().service.auto_sync.interval_ms, dayMs);
    assert.equal(service.getDashboardPayload().service.auto_sync.backoff_ms, dayMs);

    assert.equal((await service.syncNow({ reason: 'manual' })).ok, true);
    assert.equal(fake.state.spawnCalls.length, 1);
    assert.equal(scheduled.at(-1).ms, dayMs);
    service.stop();
  } finally {
    rmTempDir(dir);
  }
});

test('W06 service: concurrent manual/auto sync is merged into one App Server spawn', async () => {
  const dir = makeTempDir('tt-oai-w06-svc-singleflight-');
  try {
    const { service, fake } = createService(dir, { usageDelayMs: 80 });
    service.enable();
    const first = service.syncNow({ reason: 'manual', forceDiscovery: true });
    const second = service.syncNow({ reason: 'auto' });
    const third = service.syncNow({ reason: 'manual' });
    const results = await Promise.all([first, second, third]);
    assert.equal(fake.state.spawnCalls.length, 1, 'single-flight must spawn only once');
    for (const result of results) {
      assert.equal(result.ok, true);
      assert.equal(result.metadata.client_kind, 'npm-cli');
      assert.equal(JSON.stringify(result).includes('acct_synthetic_alpha'), false);
    }
    service.stop();
  } finally {
    rmTempDir(dir);
  }
});

test('W06 service: disable during an in-flight read discards result and marks no sync error', async () => {
  const dir = makeTempDir('tt-oai-w06-svc-disable-inflight-');
  try {
    const { service, fake } = createService(dir, { usageDelayMs: 250 });
    service.enable();
    const pending = service.syncNow({ reason: 'manual' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    service.disable();
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.discarded, true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const payload = service.getDashboardPayload();
    assert.equal(payload.service.enabled, false);
    assert.equal(payload.current, null, 'discarded read must not write a snapshot/head');
    assert.equal(payload.service.last_error_category, null);
    assert.equal(fake.state.spawnCalls.length, 1);
    const child = fake.state.children[0];
    assert.ok(child.killCalls.length >= 1, 'in-flight App Server child is cleaned up');
    service.stop();
  } finally {
    rmTempDir(dir);
  }
});

test('W06 service: account switching isolates workspaces, and unbind prevents re-collection until rebind', async () => {
  const dir = makeTempDir('tt-oai-w06-svc-switch-');
  try {
    let currentAccountId = 'acct_synthetic_alpha';
    const { service, fake } = createService(dir, {
      accountResponse: syntheticAccountRead({ chatgptAccountId: 'acct_synthetic_alpha', planType: 'plus' }),
      usageResponse: syntheticUsage({
        dates: [
          ['2026-01-01', 1000],
          ['2026-01-02', 2500]
        ]
      })
    });
    // Override discovery/account per spawn via a behavior hook to simulate a
    // different signed-in account on the second sync.
    service.adapter.clientFactory = (selected) => {
      const { AppServerClient } = require('../src/lib/official-account/app-server-client');
      const fakeForAccount = createFakeSpawn({
        accountResponse: syntheticAccountRead({
          chatgptAccountId: currentAccountId,
          planType: currentAccountId === 'acct_synthetic_alpha' ? 'plus' : 'business'
        }),
        usageResponse: syntheticUsage({
          dates: [
            ['2026-01-01', currentAccountId === 'acct_synthetic_alpha' ? 1000 : 9000],
            ['2026-01-02', currentAccountId === 'acct_synthetic_alpha' ? 2500 : 12000]
          ]
        })
      });
      fake.state.spawnCalls.push(...fakeForAccount.state.spawnCalls);
      const client = new AppServerClient({
        executable: selected.path,
        spawnImpl: fakeForAccount.spawnImpl
      });
      client.executableKind = selected.kind;
      client.clientVersion = selected.version;
      return client;
    };
    service.enable();
    const first = await service.syncNow({ reason: 'manual' });
    assert.equal(first.ok, true);
    const firstPayload = service.getDashboardPayload();
    const scopeA = firstPayload.current.workspace_scope_key;
    assert.equal(firstPayload.workspaces.length, 1);

    currentAccountId = 'acct_synthetic_beta';
    const second = await service.syncNow({ reason: 'manual' });
    assert.equal(second.ok, true);
    const secondPayload = service.getDashboardPayload();
    const scopeB = secondPayload.current.workspace_scope_key;
    assert.notEqual(scopeA, scopeB, 'different official account gets a distinct local scope');
    assert.equal(secondPayload.workspaces.length, 2);
    assert.equal(secondPayload.current.summary.lifetime_tokens, '21000');
    const firstWorkspace = secondPayload.workspaces.find((w) => w.workspace_scope_key === scopeA);
    assert.ok(firstWorkspace);
    assert.equal(firstWorkspace.plan_label, 'Plus');

    const unbind = service.unbindWorkspace(scopeB);
    assert.equal(unbind.unbound, true);
    const afterUnbind = service.getDashboardPayload();
    assert.equal(afterUnbind.current.workspace_scope_key, scopeA);
    assert.equal(afterUnbind.workspaces.length, 1);
    currentAccountId = 'acct_synthetic_beta';
    await service.syncNow({ reason: 'manual' });
    const afterIgnored = service.getDashboardPayload();
    assert.equal(afterIgnored.workspaces.length, 1, 'unbound workspace must not reappear from sync');
    assert.equal(afterIgnored.current.workspace_scope_key, scopeA);
    const rebound = service.rebindWorkspace(scopeB);
    assert.equal(rebound.rebound, true);
    const afterRebind = new OfficialAccountSyncService({
      dataDir: dir,
      discoverBinaryImpl: () => discoveryFixture(),
      spawnImpl: fake.spawnImpl
    }).getDashboardPayload();
    assert.equal(afterRebind.workspaces.length, 2);
    service.stop();
  } finally {
    rmTempDir(dir);
  }
});

test('W06 service: missing Codex and unsupported protocol degrade gracefully with capability states', async () => {
  const dirMissing = makeTempDir('tt-oai-w06-svc-missing-');
  const dirUnsupported = makeTempDir('tt-oai-w06-svc-unsupported-');
  try {
    const missing = createService(dirMissing, {}, { discover: () => discoveryFixture({ found: false }) });
    missing.service.enable();
    const r1 = await missing.service.syncNow({ reason: 'manual' });
    assert.equal(r1.ok, false);
    assert.equal(r1.error.category, 'codex_not_found');
    assert.equal(missing.service.getDashboardPayload().service.capability.state, 'not_found');
    assert.equal(missing.fake.state.spawnCalls.length, 0);
    missing.service.stop();

    const unsupported = createService(dirUnsupported, {
      initializeError: { code: -32601, message: 'Method not found' }
    });
    unsupported.service.enable();
    const r2 = await unsupported.service.syncNow({ reason: 'manual' });
    assert.equal(r2.ok, false);
    assert.equal(r2.error.category, 'method_not_found');
    const payload = unsupported.service.getDashboardPayload();
    assert.equal(payload.service.capability.state, 'unsupported_client');
    assert.equal(payload.current, null);
    assert.equal(payload.service.last_error_category, 'method_not_found');
    unsupported.service.stop();
  } finally {
    rmTempDir(dirMissing);
    rmTempDir(dirUnsupported);
  }
});

test('W06 service: timeout and process exit are categorized, bounded and leave no orphan process', async () => {
  const dirTimeout = makeTempDir('tt-oai-w06-svc-timeout-');
  const dirExit = makeTempDir('tt-oai-w06-svc-exit-');
  try {
    const timed = createService(dirTimeout, { usageDelayMs: 200 }, { usageTimeoutMs: 30, totalTimeoutMs: 500 });
    timed.service.enable();
    const r1 = await timed.service.syncNow({ reason: 'manual' });
    assert.equal(r1.ok, false);
    assert.equal(r1.error.category, 'timeout');
    const child = timed.fake.state.children[0];
    assert.ok(child.killCalls.length >= 1);
    assert.equal(timed.service.getDashboardPayload().service.last_error_category, 'timeout');
    timed.service.stop();

    const exited = createService(dirExit, { triggerExitOnUsage: true });
    exited.service.enable();
    const r2 = await exited.service.syncNow({ reason: 'manual' });
    assert.equal(r2.ok, false);
    assert.equal(r2.error.category, 'process_exit');
    exited.service.stop();
  } finally {
    rmTempDir(dirTimeout);
    rmTempDir(dirExit);
  }
});

test('W06 service: discovery cache avoids repeated probes; binary preference invalidates it', () => {
  const dir = makeTempDir('tt-oai-w06-svc-discovery-');
  try {
    const { service, getDiscoveryCalls, getLastDiscoveryOpts } = createService(dir);
    service.getDashboardPayload({ probeDiscovery: true });
    service.getDashboardPayload({ probeDiscovery: true });
    assert.equal(getDiscoveryCalls(), 1);
    assert.equal(getLastDiscoveryOpts().preference, 'auto');
    service.setBinaryPreference('desktop');
    const pref = JSON.parse(fs.readFileSync(service.preferencesFile, 'utf8'));
    assert.equal(pref.binary_preference, 'desktop');
    service.getDashboardPayload({ probeDiscovery: true });
    assert.equal(getDiscoveryCalls(), 2);
    assert.equal(getLastDiscoveryOpts().preference, 'desktop');
    assert.throws(() => service.setBinaryPreference('../../evil'));
  } finally {
    rmTempDir(dir);
  }
});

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

test('W06 local API: GET status is read-only and POST mutations require local auth token', async () => {
  const dir = makeTempDir('tt-oai-w06-api-');
  const trackerDir = makeTempDir('tt-oai-w06-api-tracker-');
  try {
    const { service } = createService(dir);
    const handler = createLocalApiHandler({
      queuePath: path.join(trackerDir, 'queue.jsonl'),
      trackerDataDir: trackerDir,
      officialAccountService: service
    });
    const url = new URL('http://127.0.0.1:7680/functions/tokentracker-official-account');

    const getRes = makeRes();
    await handler(makeReq({ method: 'GET', urlObj: url, headers: { origin: 'http://127.0.0.1:7680' } }), getRes, url);
    assert.equal(getRes.statusCode, 200);
    const payload = getRes.body();
    assert.equal(payload.schema_version, 'official-account-dashboard/v1');
    assert.equal(payload.service.enabled, false);

    const crossSite = makeRes();
    await handler(makeReq({ method: 'GET', urlObj: url, headers: { 'sec-fetch-site': 'cross-site' } }), crossSite, url);
    assert.equal(crossSite.statusCode, 401);

    const unauth = makeRes();
    await handler(makeReq({
      method: 'POST',
      urlObj: url,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'enable' })
    }), unauth, url);
    assert.equal(unauth.statusCode, 401);
    assert.equal(service.isEnabled(), false);

    const authRes = makeRes();
    await handler(makeReq({ method: 'GET', urlObj: new URL('http://127.0.0.1:7680/api/local-auth') }), authRes,
      new URL('http://127.0.0.1:7680/api/local-auth'));
    const token = authRes.body().token;
    assert.ok(token);

    const enableRes = makeRes();
    await handler(makeReq({
      method: 'POST',
      urlObj: url,
      headers: {
        'content-type': 'application/json',
        'x-tokentracker-local-auth': token,
        origin: 'http://127.0.0.1:7680'
      },
      body: JSON.stringify({ action: 'enable', sync: true })
    }), enableRes, url);
    assert.equal(enableRes.statusCode, 200);
    const enabled = enableRes.body();
    assert.equal(enabled.ok, true);
    assert.equal(enabled.payload.service.enabled, true);
    assert.equal(enabled.result.ok, true);
    assert.equal(enabled.payload.current.summary.lifetime_tokens, '3500');

    const scope = enabled.payload.current.workspace_scope_key;
    const unbindRes = makeRes();
    await handler(makeReq({
      method: 'POST',
      urlObj: url,
      headers: {
        'content-type': 'application/json',
        'x-tokentracker-local-auth': token,
        origin: 'http://127.0.0.1:7680'
      },
      body: JSON.stringify({ action: 'unbind', workspaceScopeKey: scope })
    }), unbindRes, url);
    assert.equal(unbindRes.statusCode, 200);
    assert.equal(unbindRes.body().result.unbound, true);
    assert.equal(unbindRes.body().payload.current, null);

    const badAction = makeRes();
    await handler(makeReq({
      method: 'POST',
      urlObj: url,
      headers: {
        'content-type': 'application/json',
        'x-tokentracker-local-auth': token,
        origin: 'http://127.0.0.1:7680'
      },
      body: JSON.stringify({ action: 'rm -rf' })
    }), badAction, url);
    assert.equal(badAction.statusCode, 400);
    service.stop();
  } finally {
    rmTempDir(dir);
    rmTempDir(trackerDir);
  }
});

test('W06 local API: handler without service returns 501 and no official store is created', async () => {
  const trackerDir = makeTempDir('tt-oai-w06-api-none-');
  try {
    const handler = createLocalApiHandler({
      queuePath: path.join(trackerDir, 'queue.jsonl'),
      trackerDataDir: trackerDir
    });
    const url = new URL('http://127.0.0.1:7680/functions/tokentracker-official-account');
    const res = makeRes();
    await handler(makeReq({ method: 'GET', urlObj: url }), res, url);
    assert.equal(res.statusCode, 501);
    assert.equal(fs.existsSync(path.join(trackerDir, 'official-account')), false);
  } finally {
    rmTempDir(trackerDir);
  }
});
