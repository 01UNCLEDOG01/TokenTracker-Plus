'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {
  parseLosslessJson
} = require('../src/lib/official-account/lossless-json');
const {
  extractIdentity,
  extractUsage
} = require('../src/lib/official-account/whitelist');
const {
  AppServerClient
} = require('../src/lib/official-account/app-server-client');
const {
  discoverCodexBinary
} = require('../src/lib/official-account/binary-discovery');
const {
  OfficialAccountAdapter
} = require('../src/lib/official-account/adapter');
const {
  OfficialAccountLedger
} = require('../src/lib/official-account/ledger');
const {
  makeTempDir,
  rmTempDir,
  syntheticAccountRead,
  syntheticUsage,
  createFakeSpawn
} = require('./helpers/official-account-fixtures');

function makeClient(spawnImpl, extra = {}) {
  return new AppServerClient({
    executable: 'C:\\fake\\codex.exe',
    spawnImpl,
    requestTimeoutMs: 80,
    usageTimeoutMs: 80,
    totalTimeoutMs: 300,
    killGraceMs: 10,
    ...extra
  });
}

test('lossless JSON preserves integers beyond Number.MAX_SAFE_INTEGER', () => {
  const parsed = parseLosslessJson('{"a":9007199254740993,"b":9223372036854775807,"c":12.5,"d":-42}');
  assert.equal(parsed.a, 9007199254740993n);
  assert.equal(typeof parsed.a, 'bigint');
  assert.equal(parsed.b, 9223372036854775807n);
  assert.equal(parsed.c, 12.5);
  assert.equal(parsed.d, -42);
  assert.throws(() => parseLosslessJson('{"a":}'), /Invalid JSON/);
  assert.throws(() => parseLosslessJson('{"a":1} trailing'), /Invalid JSON/);
});

test('identity extraction keeps only aliases and protocol metadata, never email or raw IDs', () => {
  const id = extractIdentity(syntheticAccountRead({
    chatgptAccountId: 'raw-workspace-id-xyz',
    planType: 'plus',
    userId: 'raw-user-id-xyz'
  }));
  assert.equal(id.accountType, 'chatgpt');
  assert.equal(id.planType, 'plus');
  assert.equal(id.workspaceIdentitySource, 'workspaceRouting.chatgptAccountId');
  assert.equal(id.accountIdentitySource, 'workspaceRouting.chatgptAccountId');
  assert.equal(id.identityStability, 'unverified');
  assert.equal(id.mergeEligible, false);
  assert.equal(id.workspaceScopeKey, null);
  const serialized = JSON.stringify(id);
  assert.equal(serialized.includes('raw-workspace-id-xyz'), false);
  assert.equal(serialized.includes('raw-user-id-xyz'), false);
  assert.equal(serialized.includes('synthetic@example.invalid'), false);
  assert.equal(serialized.includes('email'), false);

  const nested = extractIdentity(syntheticAccountRead({ routingTopLevel: false }));
  assert.equal(nested.mergeEligible, false);
  assert.equal(nested.identityStability, 'unverified');

  const missingRouting = extractIdentity({
    account: { type: 'chatgpt', email: null, planType: 'plus' },
    requiresOpenaiAuth: true
  });
  assert.equal(missingRouting.mergeEligible, false);
  assert.equal(missingRouting.workspaceScopeKey, null);
  assert.equal(missingRouting.identityStability, 'unverified');

  // planType is metadata and does not alter workspace identity for the same account ID.
  const plus = extractIdentity(syntheticAccountRead({ planType: 'plus' }));
  const business = extractIdentity(syntheticAccountRead({ planType: 'business' }));
  assert.equal(plus.observedScopeHash, business.observedScopeHash);
  assert.equal(plus.workspaceScopeKey, null);
});

test('identity extraction rejects null account and API key authentication', () => {
  assert.throws(() => extractIdentity(syntheticAccountRead({ accountNull: true })), (err) => err.category === 'auth_required');
  assert.throws(() => extractIdentity(syntheticAccountRead({ accountType: 'apiKey' })), (err) => err.category === 'api_key_account');
  assert.throws(() => extractIdentity({ requiresOpenaiAuth: true }), (err) => err.category === 'auth_required');
  assert.throws(() => extractIdentity({}), (err) => err.category === 'schema_mismatch');
});

test('usage extraction preserves null, missing, explicit zero, empty array and null buckets distinctly', () => {
  const nullFields = extractUsage({
    summary: {
      lifetimeTokens: null,
      peakDailyTokens: 10,
      longestRunningTurnSec: null,
      currentStreakDays: 0,
      longestStreakDays: 2
    },
    dailyUsageBuckets: [{ startDate: '2026-01-01', tokens: 0 }, { startDate: '2026-01-02', tokens: 10 }]
  });
  assert.equal(nullFields.summary.lifetimeTokens, null);
  assert.equal(nullFields.summaryPresence.lifetimeTokens, 'null');
  assert.equal(nullFields.summary.peakDailyTokens, '10');
  assert.equal(nullFields.summaryPresence.peakDailyTokens, 'value');
  assert.equal(nullFields.summary.longestRunningTurnSec, null);
  assert.equal(nullFields.summaryPresence.longestRunningTurnSec, 'null');
  assert.equal(nullFields.dailyBuckets[0].tokens, '0');
  assert.equal(nullFields.coverage.activeDayCount, 1);
  assert.equal(nullFields.dataState, 'partial');

  const missingFields = extractUsage({ summary: {}, dailyUsageBuckets: [] });
  assert.equal(missingFields.summaryPresence.lifetimeTokens, 'missing');
  assert.equal(missingFields.summary.lifetimeTokens, null);
  assert.equal(missingFields.dailyBucketsState, 'observed');
  assert.equal(missingFields.dailyBuckets.length, 0);
  assert.equal(missingFields.coverage.semantics, 'observed_empty_array');
  assert.equal(missingFields.dataState, 'empty_response');

  const partialWithEmptyBuckets = extractUsage({ summary: { peakDailyTokens: 5 }, dailyUsageBuckets: [] });
  assert.equal(partialWithEmptyBuckets.dataState, 'partial');

  const nullBuckets = extractUsage({ summary: { lifetimeTokens: 1 }, dailyUsageBuckets: null });
  assert.equal(nullBuckets.dailyBucketsState, 'null');
  assert.equal(nullBuckets.dailyBuckets.length, 0);
  assert.equal(nullBuckets.coverage.semantics, 'buckets_null');
  assert.equal(nullBuckets.dataState, 'partial');

  const missingBuckets = extractUsage({ summary: { lifetimeTokens: 1 } });
  assert.equal(missingBuckets.dailyBucketsState, 'missing');
  assert.equal(missingBuckets.coverage.semantics, 'buckets_missing');

  const full = extractUsage(syntheticUsage());
  assert.equal(full.dataState, 'complete');
  assert.equal(full.consistency.status, 'consistent');
  assert.equal(full.consistency.lifetimeEqualsBucketSum, true);
  assert.equal(full.consistency.peakEqualsMaxBucket, true);

  assert.throws(() => extractUsage({}), (err) => err.category === 'schema_mismatch');
  assert.throws(() => extractUsage({ summary: { lifetimeTokens: 1 }, dailyUsageBuckets: [{ startDate: '2026-01-01', tokens: 1 }, { startDate: '2026-01-01', tokens: 2 }] }), (err) => err.category === 'schema_mismatch');
  assert.throws(() => extractUsage({ summary: { lifetimeTokens: -1 } }), (err) => err.category === 'schema_mismatch');
  assert.throws(() => extractUsage({ summary: { lifetimeTokens: 1.5 } }), (err) => err.category === 'schema_mismatch');
});

test('usage extraction handles large synthetic integers without rounding', () => {
  const rawLine = '{"summary":{"lifetimeTokens":9223372036854775807,"peakDailyTokens":9007199254740993,"longestRunningTurnSec":3600,"currentStreakDays":1,"longestStreakDays":1},"dailyUsageBuckets":[{"startDate":"2026-01-01","tokens":9007199254740993}]}';
  const parsed = parseLosslessJson(rawLine);
  const usage = extractUsage(parsed);
  assert.equal(usage.summary.lifetimeTokens, '9223372036854775807');
  assert.equal(usage.summary.peakDailyTokens, '9007199254740993');
  assert.equal(usage.dailyBuckets[0].tokens, '9007199254740993');
  assert.equal(usage.consistency.status, 'inconsistent'); // detects peak/sum mismatch instead of rounding
  assert.equal(usage.consistency.peakEqualsMaxBucket, true);
  assert.equal(usage.consistency.lifetimeEqualsBucketSum, false);
});

test('AppServerClient executes the read-only protocol sequence with exact ids and excludes threadId', async () => {
  const fake = createFakeSpawn();
  fake.state.spawnCalls.length = 0;
  const client = makeClient(fake.spawnImpl);
  client.executableKind = 'npm-cli';
  client.clientVersion = '0.0.0-test';
  const result = await client.readAccountAndUsage();
  assert.equal(result.account.requiresOpenaiAuth, true);
  assert.equal(result.usage.summary.lifetimeTokens, 3500);
  assert.equal(result.metadata.protocolSequence.join(','), 'initialize,initialized,account/read,account/usage/read,account/read:confirm');
  assert.equal(result.accountConfirm.requiresOpenaiAuth, true);
  assert.equal(result.metadata.accountUpdatedNotifications, 0);
  assert.equal(result.metadata.exitCode, 0);
  assert.equal(fake.state.spawnCalls[0].args.join(' '), 'app-server --stdio');
  assert.equal(fake.state.spawnCalls[0].spawnOptions.shell, false);
  assert.equal(fake.state.initializedNotificationCount, 1);
  const accountReq = fake.state.requests.find((r) => r.method === 'account/read' && r.id === 2);
  assert.equal(accountReq.id, 2);
  assert.equal(accountReq.params.refreshToken, false);
  const confirmReq = fake.state.requests.find((r) => r.method === 'account/read' && r.id === 8);
  assert.equal(confirmReq.params.refreshToken, false);
  const usageReq = fake.state.requests.find((r) => r.method === 'account/usage/read');
  assert.equal(usageReq.id, 7);
  assert.equal(Object.prototype.hasOwnProperty.call(usageReq, 'params'), false);
  assert.equal(fake.state.children[0].killCalls.length >= 1, true);
});

test('AppServerClient refuses server-initiated requests and never prints or logs params', async () => {
  let serverRequest;
  const fake = createFakeSpawn({
    onInitialized(msg, ch) {
      serverRequest = { id: 99, method: 'item/tool/call', params: { token: 'TOP_SECRET_SHOULD_NOT_BE_ECHOED' } };
      ch.emitJson(serverRequest);
    }
  });
  const client = makeClient(fake.spawnImpl);
  const result = await client.readAccountAndUsage();
  assert.equal(result.metadata.serverRequestsIgnored, 1);
  const refusal = fake.state.requests.find((r) => r.id === 99);
  assert.equal(refusal.error.code, -32601);
  assert.equal(JSON.stringify(result).includes('TOP_SECRET_SHOULD_NOT_BE_ECHOED'), false);
});

test('AppServerClient maps JSON-RPC errors to stable categories without retaining messages', async () => {
  const cases = [
    [{ usageError: { code: -32601, message: 'unknown method account/usage/read' } }, 'method_not_found'],
    [{ usageError: { code: -32000, message: 'authentication expired for person@example.com' } }, 'auth_expired'],
    [{ usageError: { code: -32000, message: 'rate limit exceeded' } }, 'rate_limited'],
    [{ usageError: { code: -32000, message: 'permission denied' } }, 'forbidden']
  ];
  for (const [opts, category] of cases) {
    const fake = createFakeSpawn(opts);
    const client = makeClient(fake.spawnImpl);
    await assert.rejects(client.readAccountAndUsage(), (err) => {
      assert.equal(err.category, category);
      assert.equal(JSON.stringify(err).includes('person@example.com'), false);
      assert.equal(String(err.message).includes('person@example.com'), false);
      return true;
    });
  }
});

test('AppServerClient handles timeout, process exit, invalid JSON, malformed response and cancellation', async () => {
  {
    const fake = createFakeSpawn({ noUsageResponse: true });
    const client = makeClient(fake.spawnImpl, { usageTimeoutMs: 30, totalTimeoutMs: 200 });
    await assert.rejects(client.readAccountAndUsage(), (err) => err.category === 'timeout');
    assert.equal(fake.state.children[0].killed, true);
  }
  {
    const fake = createFakeSpawn({ triggerExitOnUsage: true });
    const client = makeClient(fake.spawnImpl);
    await assert.rejects(client.readAccountAndUsage(), (err) => err.category === 'process_exit');
  }
  {
    const fake = createFakeSpawn({ usageRawLine: 'not-valid-json\n' });
    const client = makeClient(fake.spawnImpl);
    await assert.rejects(client.readAccountAndUsage(), (err) => err.category === 'invalid_json');
  }
  {
    const fake = createFakeSpawn({
      onRequest(msg, ch) {
        if (msg.id === 7 && msg.method === 'account/usage/read') {
          ch.emitJson({ id: 7 });
          return true;
        }
        return false;
      }
    });
    const client = makeClient(fake.spawnImpl);
    await assert.rejects(client.readAccountAndUsage(), (err) => err.category === 'schema_mismatch');
  }
  {
    const fake = createFakeSpawn({ noUsageResponse: true });
    const client = makeClient(fake.spawnImpl, { usageTimeoutMs: 500, totalTimeoutMs: 1000 });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 15);
    await assert.rejects(client.readAccountAndUsage({ signal: controller.signal }), (err) => err.category === 'cancelled');
    assert.equal(fake.state.children[0].killed, true);
  }
  {
    const fake = createFakeSpawn({ usageRawLine: `${'x'.repeat(200)}\n` });
    const client = makeClient(fake.spawnImpl, { maxResponseBytes: 50 });
    await assert.rejects(client.readAccountAndUsage(), (err) => err.category === 'response_too_large');
  }
});

test('binary discovery prefers stable npm CLI by default and supports Desktop, override and macOS candidates', () => {
  const desktopRoot = 'C:\\Users\\Test\\AppData\\Local\\OpenAI\\Codex\\bin';
  const desktopExe = `${desktopRoot}\\buildA\\codex.exe`;
  const npmExe = 'C:\\Users\\Test\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe';
  const files = new Set([desktopExe, npmExe]);
  const fakeFs = {
    constants: { X_OK: 1 },
    statSync(p) {
      if (files.has(p)) return { isFile: () => true };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    accessSync(p) { if (!files.has(p)) throw new Error('EACCES'); },
    readdirSync(dir) {
      if (dir === desktopRoot) return [{ name: 'buildA', isDirectory: () => true }];
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }
  };
  const spawnSyncImpl = (exe) => {
    if (exe === npmExe) return { status: 0, stdout: 'codex-cli 0.165.0\n', stderr: '' };
    if (exe === desktopExe) return { status: 0, stdout: 'codex 0.178.0-alpha.5\n', stderr: '' };
    return { status: 1, stdout: '', stderr: '' };
  };
  const env = {
    LOCALAPPDATA: 'C:\\Users\\Test\\AppData\\Local',
    APPDATA: 'C:\\Users\\Test\\AppData\\Roaming',
    PATH: ''
  };
  const auto = discoverCodexBinary({ platform: 'win32', env, homedir: 'C:\\Users\\Test', fsImpl: fakeFs, spawnSyncImpl });
  assert.equal(auto.found, true);
  assert.equal(auto.selected.kind, 'npm-cli');
  assert.equal(auto.selected.version, '0.165.0');
  assert.equal(auto.selected.path, npmExe);
  assert.equal(auto.candidates.some((c) => c.kind === 'desktop-builtin' && c.ok && c.version === '0.178.0-alpha.5'), true);

  const desktopPref = discoverCodexBinary({ platform: 'win32', env, homedir: 'C:\\Users\\Test', fsImpl: fakeFs, spawnSyncImpl, preference: 'desktop' });
  assert.equal(desktopPref.selected.kind, 'desktop-builtin');
  assert.equal(desktopPref.selected.version, '0.178.0-alpha.5');

  const override = discoverCodexBinary({ platform: 'win32', env, homedir: 'C:\\Users\\Test', fsImpl: fakeFs, spawnSyncImpl, overridePath: npmExe });
  assert.equal(override.selected.kind, 'override');
  assert.equal(override.selected.version, '0.165.0');

  const emptyFs = {
    constants: { X_OK: 1 },
    statSync() { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
    accessSync() { throw new Error('EACCES'); },
    readdirSync() { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }
  };
  const none = discoverCodexBinary({ platform: 'win32', env, homedir: 'C:\\Users\\Test', fsImpl: emptyFs, spawnSyncImpl });
  assert.equal(none.found, false);
  assert.equal(none.selected, null);

  const macDesktop = '/Applications/Codex.app/Contents/Resources/codex';
  const macNpm = '/usr/local/bin/codex';
  const macFiles = new Set([macDesktop, macNpm]);
  const macFs = {
    constants: { X_OK: 1 },
    statSync(p) { if (macFiles.has(p)) return { isFile: () => true }; throw new Error('ENOENT'); },
    accessSync(p) { if (!macFiles.has(p)) throw new Error('EACCES'); },
    readdirSync() { throw new Error('ENOENT'); }
  };
  const macSpawn = (exe) => {
    if (exe === macDesktop) return { status: 0, stdout: 'codex 0.178.0-alpha.5\n' };
    if (exe === macNpm) return { status: 0, stdout: 'codex-cli 0.165.0\n' };
    return { status: 1, stdout: '' };
  };
  const mac = discoverCodexBinary({ platform: 'darwin', env: { PATH: '/usr/local/bin:/opt/homebrew/bin' }, homedir: '/Users/test', fsImpl: macFs, spawnSyncImpl: macSpawn, preference: 'desktop' });
  assert.equal(mac.found, true);
  assert.equal(mac.selected.path, macDesktop);

  // Official Codex shipped inside ChatGPT.app (codex-cli/CodexCLI.app) must
  // also be discovered as a desktop candidate.
  const macChatGpt = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
  const macChatGptFs = {
    constants: { X_OK: 1 },
    statSync(p) { if (p === macChatGpt) return { isFile: () => true }; throw new Error('ENOENT'); },
    accessSync(p) { if (p !== macChatGpt) throw new Error('EACCES'); },
    readdirSync() { throw new Error('ENOENT'); }
  };
  const macChatGptSpawn = (exe) => {
    if (exe === macChatGpt) return { status: 0, stdout: 'codex-cli 0.178.0-alpha.5\n' };
    return { status: 1, stdout: '' };
  };
  const macChatGptFound = discoverCodexBinary({ platform: 'darwin', env: { PATH: '/usr/local/bin:/opt/homebrew/bin' }, homedir: '/Users/test', fsImpl: macChatGptFs, spawnSyncImpl: macChatGptSpawn, preference: 'desktop' });
  assert.equal(macChatGptFound.found, true);
  assert.equal(macChatGptFound.selected.path, macChatGpt);
  assert.equal(macChatGptFound.selected.kind, 'desktop-builtin');
  assert.equal(macChatGptFound.selected.version, '0.178.0-alpha.5');
});

test('adapter reports no Codex executable as codex_not_found without writing a current snapshot', async () => {
  const dir = makeTempDir();
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const adapter = new OfficialAccountAdapter({
      ledger,
      discoverBinaryImpl: () => ({ selected: null, candidates: [], found: false })
    });
    const result = await adapter.sync();
    assert.equal(result.ok, false);
    assert.equal(result.error.category, 'codex_not_found');
    assert.equal(ledger.listWorkspaces().length, 0);
    assert.equal(ledger.loadState().last_error_category, 'codex_not_found');
  } finally {
    rmTempDir(dir);
  }
});

test('adapter maps null account, API key account and auth expiry to stable categories', async () => {
  const cases = [
    [{ accountResponse: syntheticAccountRead({ accountNull: true }) }, 'auth_required'],
    [{ accountResponse: syntheticAccountRead({ accountType: 'apiKey' }) }, 'api_key_account'],
    [{ accountError: { code: -32000, message: 'token expired' } }, 'auth_expired'],
    [{ usageError: { code: -32601, message: 'method not found' } }, 'method_not_found'],
    [{ usageResponse: { summary: null } }, 'schema_mismatch']
  ];
  for (const [fakeOptions, category] of cases) {
    const dir = makeTempDir();
    try {
      const fake = createFakeSpawn(fakeOptions);
      const ledger = new OfficialAccountLedger({ dataDir: dir });
      const adapter = new OfficialAccountAdapter({
        ledger,
        discoverBinaryImpl: () => ({ selected: { kind: 'npm-cli', version: '0.0.0-test', path: 'C:\\fake\\codex.exe' } }),
        clientFactory: () => makeClient(fake.spawnImpl),
        sleep: async () => {},
        retryOptions: { maxAttempts: 1, baseMs: 1, capMs: 1 }
      });
      const result = await adapter.sync();
      assert.equal(result.ok, false);
      assert.equal(result.error.category, category);
      assert.equal(ledger.listWorkspaces().length, 0);
    } finally {
      rmTempDir(dir);
    }
  }
});

test('adapter retries transient failures with bounded attempts and then succeeds', async () => {
  const dir = makeTempDir();
  try {
    let calls = 0;
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const adapter = new OfficialAccountAdapter({
      ledger,
      discoverBinaryImpl: () => ({ selected: { kind: 'npm-cli', version: '0.0.0-test', path: 'C:\\fake\\codex.exe' } }),
      clientFactory: () => {
        calls += 1;
        const fake = createFakeSpawn(calls === 1 ? { usageError: { code: -32000, message: 'rate limit exceeded' } } : {});
        return makeClient(fake.spawnImpl);
      },
      sleep: async () => {},
      retryOptions: { maxAttempts: 3, baseMs: 1, capMs: 1 }
    });
    const result = await adapter.sync();
    assert.equal(result.ok, true);
    assert.equal(calls, 2);
    assert.equal(result.metadata.attempts, 2);

    let calls2 = 0;
    const ledger2 = new OfficialAccountLedger({ dataDir: `${dir}-bounded` });
    const adapter2 = new OfficialAccountAdapter({
      ledger: ledger2,
      discoverBinaryImpl: () => ({ selected: { kind: 'npm-cli', version: '0.0.0-test', path: 'C:\\fake\\codex.exe' } }),
      clientFactory: () => {
        calls2 += 1;
        const fake = createFakeSpawn({ triggerExitOnUsage: true });
        return makeClient(fake.spawnImpl);
      },
      sleep: async () => {},
      retryOptions: { maxAttempts: 2, baseMs: 1, capMs: 1 }
    });
    const result2 = await adapter2.sync();
    assert.equal(result2.ok, false);
    assert.equal(result2.error.category, 'process_exit');
    assert.equal(calls2, 2);
    rmTempDir(`${dir}-bounded`);
  } finally {
    rmTempDir(dir);
  }
});

test('adapter coalesces concurrent reads into one App Server call', async () => {
  const dir = makeTempDir();
  try {
    const fake = createFakeSpawn({ usageDelayMs: 20 });
    let factoryCalls = 0;
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const adapter = new OfficialAccountAdapter({
      ledger,
      discoverBinaryImpl: () => ({ selected: { kind: 'npm-cli', version: '0.0.0-test', path: 'C:\\fake\\codex.exe' } }),
      clientFactory: () => {
        factoryCalls += 1;
        return makeClient(fake.spawnImpl);
      },
      sleep: async () => {},
      retryOptions: { maxAttempts: 1 }
    });
    const [a, b, c] = await Promise.all([adapter.sync(), adapter.sync(), adapter.sync()]);
    assert.equal(factoryCalls, 1);
    assert.equal(fake.state.children.length, 1);
    assert.equal(a, b);
    assert.equal(b, c);
    assert.equal(a.ok, true);
    assert.equal(a.status, 'current');
  } finally {
    rmTempDir(dir);
  }
});

test('generation guard discards in-flight results after an account switch and isolates workspaces', async () => {
  const dir = makeTempDir();
  try {
    let resolveUsage;
    const fake = createFakeSpawn({
      onRequest(msg, ch) {
        if (msg.id === 7 && msg.method === 'account/usage/read') {
          resolveUsage = () => ch.emitJson({ id: 7, result: syntheticUsage() });
          return true;
        }
        return false;
      }
    });
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const adapter = new OfficialAccountAdapter({
      ledger,
      discoverBinaryImpl: () => ({ selected: { kind: 'npm-cli', version: '0.0.0-test', path: 'C:\\fake\\codex.exe' } }),
      clientFactory: () => makeClient(fake.spawnImpl, { usageTimeoutMs: 1000, totalTimeoutMs: 2000 }),
      sleep: async () => {},
      retryOptions: { maxAttempts: 1 }
    });
    const pending = adapter.sync();
    // Wait until account/usage/read is issued, then switch context before response.
    await new Promise((resolve) => {
      const check = () => (resolveUsage ? resolve() : setTimeout(check, 2));
      check();
    });
    adapter.setActiveWorkspace('workspace_scope_other_account');
    resolveUsage();
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.discarded, true);
    assert.equal(result.error.category, 'stale_generation');
    assert.equal(ledger.listWorkspaces().length, 0);

    // Subsequent sync for the new account commits only to the new workspace.
    const fakeB = createFakeSpawn({ accountResponse: syntheticAccountRead({ chatgptAccountId: 'acct_synthetic_beta' }) });
    adapter.discoverBinaryImpl = () => ({ selected: { kind: 'npm-cli', version: '0.0.0-test', path: 'C:\\fake\\codex.exe' } });
    adapter.clientFactory = () => makeClient(fakeB.spawnImpl);
    const resultB = await adapter.sync();
    assert.equal(resultB.ok, true);
    const heads = ledger.listWorkspaces();
    assert.equal(heads.length, 1);
    assert.equal(resultB.account.workspaceScopeKey !== 'workspace_scope_other_account', true);
    assert.equal(adapter.getCurrentView('workspace_scope_other_account'), null);
  } finally {
    rmTempDir(dir);
  }
});

test('adapter sync result never contains email, raw account identifiers or credentials', async () => {
  const dir = makeTempDir();
  try {
    const fake = createFakeSpawn({
      accountResponse: syntheticAccountRead({
        chatgptAccountId: 'raw-sensitive-workspace-id-123',
        userId: 'raw-sensitive-user-id-456'
      })
    });
    fake.state.children = [];
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const adapter = new OfficialAccountAdapter({
      ledger,
      discoverBinaryImpl: () => ({ selected: { kind: 'npm-cli', version: '0.0.0-test', path: 'C:\\fake\\codex.exe' } }),
      clientFactory: () => makeClient(fake.spawnImpl),
      sleep: async () => {},
      retryOptions: { maxAttempts: 1 }
    });
    const result = await adapter.sync();
    assert.equal(result.ok, true);
    const text = JSON.stringify(result);
    for (const forbidden of [
      'raw-sensitive-workspace-id-123',
      'raw-sensitive-user-id-456',
      'synthetic@example.invalid',
      'Bearer',
      'refresh_token',
      'access_token'
    ]) {
      assert.equal(text.includes(forbidden), false, `result leaked ${forbidden}`);
    }
    const snapDir = path.join(dir, 'snapshots');
    assert.equal(require('fs').existsSync(snapDir), true);
    const allFiles = [];
    const walk = (d) => {
      for (const e of require('fs').readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p); else allFiles.push(p);
      }
    };
    walk(dir);
    for (const f of allFiles) {
      const txt = require('fs').readFileSync(f, 'utf8');
      assert.equal(txt.includes('raw-sensitive-workspace-id-123'), false, `ledger file leaked raw id: ${f}`);
      assert.equal(txt.includes('raw-sensitive-user-id-456'), false);
      assert.equal(txt.includes('synthetic@example.invalid'), false);
    }
  } finally {
    rmTempDir(dir);
  }
});