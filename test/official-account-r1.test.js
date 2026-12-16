'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const { OfficialAccountLedger } = require('../src/lib/official-account/ledger');
const { OfficialAccountAdapter } = require('../src/lib/official-account/adapter');
const { AppServerClient } = require('../src/lib/official-account/app-server-client');
const { extractIdentity, extractUsage } = require('../src/lib/official-account/whitelist');
const { writeJsonAtomicSync } = require('../src/lib/atomic-json');
const {
  makeTempDir,
  rmTempDir,
  syntheticAccountRead,
  syntheticUsage,
  ledgerInput,
  createFakeSpawn
} = require('./helpers/official-account-fixtures');

function makeClient(spawnImpl, extra = {}) {
  return new AppServerClient({
    executable: 'C:\\fake\\codex.exe',
    spawnImpl,
    requestTimeoutMs: 80,
    usageTimeoutMs: 80,
    totalTimeoutMs: 250,
    killGraceMs: 10,
    ...extra
  });
}

function syntheticUsageWithDates(dates, extra = {}) {
  return syntheticUsage({ dates, ...extra });
}

// ---------------------------------------------------------------------------
// R01 — identity uniqueness is not proven by the protocol; never auto-merge.
// ---------------------------------------------------------------------------

test('R01 identity extraction is conservatively unverified and never claims merge eligibility', () => {
  const id = extractIdentity(syntheticAccountRead({
    chatgptAccountId: 'raw-workspace-id-xyz',
    planType: 'product',
    userId: 'raw-user-id-xyz'
  }));
  assert.equal(id.mergeEligible, false);
  assert.equal(id.identityStability, 'unverified');
  assert.equal(id.mergeBlockedReason, 'workspace_or_member_identity_not_proven');
  assert.equal(typeof id.observedScopeHash, 'string');
  assert.equal(id.observedScopeHash.length > 0, true);
  assert.equal(id.workspaceScopeKey, null, 'observed hash must not be exposed as a globally merged scope key');
  assert.equal(id.workspaceIdentityStable, false);
  assert.equal(id.accountIdentityStable, false);
  assert.equal(id.accountIdentitySource, 'workspaceRouting.chatgptAccountId');
  const serialized = JSON.stringify(id);
  for (const raw of ['raw-workspace-id-xyz', 'raw-user-id-xyz', 'synthetic@example.invalid']) {
    assert.equal(serialized.includes(raw), false);
  }
  // plan is metadata only, it must not change observed scope hash
  const plus = extractIdentity(syntheticAccountRead({ chatgptAccountId: 'acct_same', planType: 'plus' }));
  const business = extractIdentity(syntheticAccountRead({ chatgptAccountId: 'acct_same', planType: 'business' }));
  assert.equal(plus.observedScopeHash, business.observedScopeHash);
  assert.equal(plus.mergeEligible, false);
  assert.equal(business.mergeEligible, false);
});

test('R01 separate installations never auto-merge the same observed account/workspace identity', () => {
  const dirA = makeTempDir('-a');
  const dirB = makeTempDir('-b');
  try {
    const ledgerA = new OfficialAccountLedger({ dataDir: dirA });
    const ledgerB = new OfficialAccountLedger({ dataDir: dirB });
    const inputA = ledgerInput({
      identityOptions: { chatgptAccountId: 'acct_shared_synthetic', planType: 'business' },
      capturedAt: '2026-02-01T00:00:00.000Z',
      receivedAt: '2026-02-01T00:00:10.000Z'
    });
    const inputB = { ...inputA };
    const resultA = ledgerA.appendSnapshot(inputA);
    const resultB = ledgerB.appendSnapshot(inputB);
    assert.equal(resultA.status, 'current');
    assert.equal(resultB.status, 'current');
    assert.notEqual(resultA.workspaceScopeKey, resultB.workspaceScopeKey, 'different installations must use different local-only scope keys');
    const snapA = ledgerA.readSnapshotById(resultA.workspaceScopeKey, resultA.snapshotId);
    const snapB = ledgerB.readSnapshotById(resultB.workspaceScopeKey, resultB.snapshotId);
    assert.equal(snapA.identity.merge_eligible, false);
    assert.equal(snapB.identity.merge_eligible, false);
    assert.equal(snapA.identity.identity_stability, 'unverified');
    assert.equal(snapA.identity.observed_scope_hash, snapB.identity.observed_scope_hash);
    assert.notEqual(snapA.identity.workspace_scope_key, snapB.identity.workspace_scope_key);
    assert.equal(ledgerA.listWorkspaces().length, 1);
    assert.equal(ledgerB.listWorkspaces().length, 1);

    // Same installation, same observed identity => local scope key stays stable.
    const inputA2 = ledgerInput({
      identityOptions: { chatgptAccountId: 'acct_shared_synthetic', planType: 'business' },
      capturedAt: '2026-02-02T00:00:00.000Z',
      receivedAt: '2026-02-02T00:00:10.000Z',
      usageOptions: { dates: [['2026-02-01', 5000]] }
    });
    const resultA2 = ledgerA.appendSnapshot(inputA2);
    assert.equal(resultA2.workspaceScopeKey, resultA.workspaceScopeKey);
  } finally {
    rmTempDir(dirA);
    rmTempDir(dirB);
  }
});

// ---------------------------------------------------------------------------
// R02 — external account switch between account/read and account/usage/read.
// ---------------------------------------------------------------------------

test('R02 client performs post-usage account confirmation with read-only params', async () => {
  const fake = createFakeSpawn({
    onRequest(msg, ch) {
      if (msg.id === 8 && msg.method === 'account/read') {
        ch.emitJson({ id: 8, result: syntheticAccountRead() });
        return true;
      }
      return false;
    }
  });
  const client = makeClient(fake.spawnImpl);
  const result = await client.readAccountAndUsage();
  assert.equal(result.account.requiresOpenaiAuth, true);
  assert.equal(result.accountConfirm.requiresOpenaiAuth, true);
  assert.deepEqual(result.metadata.protocolSequence, [
    'initialize',
    'initialized',
    'account/read',
    'account/usage/read',
    'account/read:confirm'
  ]);
  const confirmReq = fake.state.requests.find((r) => r.id === 8);
  assert.equal(confirmReq.method, 'account/read');
  assert.equal(confirmReq.params.refreshToken, false);
  assert.equal(result.metadata.accountUpdatedNotifications, 0);
});

test('R02 adapter discards response when account/read changes between pre-check and post-confirmation', async () => {
  const dir = makeTempDir();
  try {
    const fake = createFakeSpawn({
      accountResponse: syntheticAccountRead({ chatgptAccountId: 'acct_before_switch' }),
      onRequest(msg, ch) {
        if (msg.id === 8 && msg.method === 'account/read') {
          ch.emitJson({ id: 8, result: syntheticAccountRead({ chatgptAccountId: 'acct_after_switch' }) });
          return true;
        }
        return false;
      }
    });
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const adapter = new OfficialAccountAdapter({
      ledger,
      discoverBinaryImpl: () => ({ selected: { kind: 'npm-cli', version: '0.0.0-test', path: 'C:\\fake\\codex.exe' } }),
      clientFactory: () => makeClient(fake.spawnImpl),
      sleep: async () => {},
      retryOptions: { maxAttempts: 1 }
    });
    const result = await adapter.sync();
    assert.equal(result.ok, false);
    assert.equal(result.discarded, true);
    assert.equal(result.error.category, 'account_context_changed');
    assert.equal(ledger.listWorkspaces({ includeUnbound: true }).length, 0);
    assert.equal(fs.existsSync(path.join(dir, 'heads')) ? fs.readdirSync(path.join(dir, 'heads')).length : 0, 0);
    // No screenshot of raw ids leaked into result
    assert.equal(JSON.stringify(result).includes('acct_before_switch'), false);
    assert.equal(JSON.stringify(result).includes('acct_after_switch'), false);
  } finally {
    rmTempDir(dir);
  }
});

test('R02 adapter discards response when account/updated notification arrives during the read sequence', async () => {
  const dir = makeTempDir();
  try {
    const fake = createFakeSpawn({
      onRequest(msg, ch) {
        if (msg.id === 7 && msg.method === 'account/usage/read') {
          ch.emitJson({ method: 'account/updated', params: { authMode: 'chatgpt', planType: 'business' } });
          ch.emitJson({ id: 7, result: syntheticUsage() });
          return true;
        }
        if (msg.id === 8 && msg.method === 'account/read') {
          ch.emitJson({ id: 8, result: syntheticAccountRead() });
          return true;
        }
        return false;
      }
    });
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const adapter = new OfficialAccountAdapter({
      ledger,
      discoverBinaryImpl: () => ({ selected: { kind: 'npm-cli', version: '0.0.0-test', path: 'C:\\fake\\codex.exe' } }),
      clientFactory: () => makeClient(fake.spawnImpl),
      sleep: async () => {},
      retryOptions: { maxAttempts: 1 }
    });
    const result = await adapter.sync();
    assert.equal(result.ok, false);
    assert.equal(result.discarded, true);
    assert.equal(result.error.category, 'account_context_changed');
    assert.equal(ledger.listWorkspaces({ includeUnbound: true }).length, 0);
  } finally {
    rmTempDir(dir);
  }
});

test('R02 benign known account/updated metadata matching confirmed identity is accepted with transparency metadata', async () => {
  const dir = makeTempDir();
  try {
    const fake = createFakeSpawn({
      onRequest(msg, ch) {
        if (msg.id === 7 && msg.method === 'account/usage/read') {
          ch.emitJson({ method: 'account/updated', params: { authMode: 'chatgpt', planType: 'plus', reason: 'workspaceRoutingReady' } });
          ch.emitJson({ id: 7, result: syntheticUsage() });
          return true;
        }
        return false;
      }
    });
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
    assert.equal(result.status, 'current');
    assert.equal(result.discarded, false);
    assert.equal(result.metadata.accountUpdatedNotifications, 1);
    assert.equal(result.metadata.accountUpdatedMetadataConsistent, true);
    assert.equal(ledger.listWorkspaces({ includeUnbound: true }).length, 1);
  } finally {
    rmTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// R03 — atomic replacement, crash recovery, controls persistence, multi-process.
// ---------------------------------------------------------------------------

test('R03 head replacement failure preserves previous head and recovers cleanly on retry', () => {
  const dir = makeTempDir();
  try {
    let failHeadWrite = false;
    const ledger = new OfficialAccountLedger({
      dataDir: dir,
      atomicWriteJson(filePath, value) {
        if (failHeadWrite && filePath.includes(`${path.sep}heads${path.sep}`)) {
          throw Object.assign(new Error('simulated EIO'), { code: 'EIO' });
        }
        return writeJsonAtomicSync(filePath, value);
      }
    });
    const first = ledger.appendSnapshot(ledgerInput({
      capturedAt: '2026-03-01T00:00:00.000Z',
      receivedAt: '2026-03-01T00:00:10.000Z'
    }));
    assert.equal(first.status, 'current');
    const scope = first.workspaceScopeKey;
    const headBefore = fs.readFileSync(ledger.headFile(scope), 'utf8');
    assert.equal(JSON.parse(headBefore).current_snapshot_id, first.snapshotId);

    failHeadWrite = true;
    const secondInput = ledgerInput({
      capturedAt: '2026-03-02T00:00:00.000Z',
      receivedAt: '2026-03-02T00:00:10.000Z',
      usageOptions: { dates: [['2026-01-01', 1000], ['2026-01-02', 5000]] }
    });
    assert.throws(() => ledger.appendSnapshot(secondInput), (err) => err.category === 'ledger_io_error');
    const headAfterFailure = JSON.parse(fs.readFileSync(ledger.headFile(scope), 'utf8'));
    assert.equal(headAfterFailure.current_snapshot_id, first.snapshotId, 'old head must remain intact, never deleted');
    assert.equal(ledger.getCurrentView(scope, { now: new Date('2026-03-02T01:00:00Z') }).snapshot.summary.lifetimeTokens, '3500');

    failHeadWrite = false;
    const retry = ledger.appendSnapshot(secondInput);
    assert.equal(retry.headChanged, true);
    assert.equal(retry.status, 'current');
    const headAfterRetry = ledger.readHead(scope);
    assert.equal(headAfterRetry.current_snapshot_id, retry.snapshotId);
  } finally {
    rmTempDir(dir);
  }
});

test('R03 process exit during head write leaves old head readable and never corrupts target', () => {
  const dir = makeTempDir();
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const first = ledger.appendSnapshot(ledgerInput({
      capturedAt: '2026-03-01T00:00:00.000Z',
      receivedAt: '2026-03-01T00:00:10.000Z'
    }));
    const scope = first.workspaceScopeKey;
    const childScript = `
      const fs = require('fs');
      const path = require('path');
      const { OfficialAccountLedger } = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'lib', 'official-account', 'ledger.js'))});
      const { ledgerInput } = require(${JSON.stringify(path.join(__dirname, 'helpers', 'official-account-fixtures.js'))});
      const ledger = new OfficialAccountLedger({
        dataDir: process.env.LEDGER_DIR,
        atomicWriteJson(filePath, value) {
          if (filePath.includes(path.sep + 'heads' + path.sep)) {
            fs.writeFileSync(filePath + '.tmp.simulated-crash', '{"partial":', 'utf8');
            process.exit(77);
          }
          return require(${JSON.stringify(path.join(__dirname, '..', 'src', 'lib', 'atomic-json.js'))}).writeJsonAtomicSync(filePath, value);
        }
      });
      ledger.appendSnapshot(ledgerInput({
        capturedAt: '2026-03-02T00:00:00.000Z',
        receivedAt: '2026-03-02T00:00:10.000Z',
        usageOptions: { dates: [['2026-01-01', 1000], ['2026-01-02', 5000]] }
      }));
    `;
    const child = childProcess.spawnSync(process.execPath, ['-e', childScript], {
      env: { ...process.env, LEDGER_DIR: dir },
      encoding: 'utf8'
    });
    assert.equal(child.status, 77, child.stderr || child.stdout);
    const headAfterCrash = JSON.parse(fs.readFileSync(ledger.headFile(scope), 'utf8'));
    assert.equal(headAfterCrash.current_snapshot_id, first.snapshotId);
    // Orphan temp file is not treated as a head/workspace
    assert.equal(ledger.listWorkspaces().length, 1);
    // Next normal snapshot works
    const next = ledger.appendSnapshot(ledgerInput({
      capturedAt: '2026-03-03T00:00:00.000Z',
      receivedAt: '2026-03-03T00:00:10.000Z',
      usageOptions: { dates: [['2026-01-01', 1000], ['2026-01-02', 7000]] }
    }));
    assert.equal(next.status, 'current');
    assert.equal(next.headChanged, true);
  } finally {
    rmTempDir(dir);
  }
});

test('R03 missing head is rebuilt from snapshots; unbind tombstone survives head loss', () => {
  const dir = makeTempDir();
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const first = ledger.appendSnapshot(ledgerInput({
      capturedAt: '2026-03-01T00:00:00.000Z',
      receivedAt: '2026-03-01T00:00:10.000Z'
    }));
    const scope = first.workspaceScopeKey;
    // Delete head index only; snapshot remains.
    fs.rmSync(ledger.headFile(scope), { force: true });
    const reopened = new OfficialAccountLedger({ dataDir: dir });
    assert.equal(reopened.listWorkspaces({ includeUnbound: true }).length, 1);
    const view = reopened.getCurrentView(scope, { now: new Date('2026-03-01T01:00:00Z') });
    assert.ok(view);
    assert.equal(view.snapshot.snapshot_id, first.snapshotId);
    assert.equal(fs.existsSync(ledger.headFile(scope)), true, 'head index should be rebuilt atomically');

    // Now unbind, delete both head (and state if corrupt) — unbound must never auto re-enable.
    reopened.unbindWorkspace(scope);
    fs.rmSync(ledger.headFile(scope), { force: true });
    const reopened2 = new OfficialAccountLedger({ dataDir: dir });
    const heads = reopened2.listWorkspaces({ includeUnbound: true });
    assert.equal(heads.length, 1);
    assert.notEqual(heads[0].unbound_at, null);
    assert.equal(reopened2.getCurrentView(scope), null);
    const retry = reopened2.appendSnapshot(ledgerInput({
      capturedAt: '2026-03-02T00:00:00.000Z',
      receivedAt: '2026-03-02T00:00:10.000Z',
      usageOptions: { dates: [['2026-02-01', 1000], ['2026-02-02', 6000]] }
    }));
    assert.equal(retry.status, 'unbound_ignored');
    assert.equal(retry.headChanged, false);
    assert.equal(reopened2.getCurrentView(scope), null);
  } finally {
    rmTempDir(dir);
  }
});

test('R03 disabled and unbound control state survives state.json corruption', () => {
  const dir = makeTempDir();
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const first = ledger.appendSnapshot(ledgerInput({
      capturedAt: '2026-03-01T00:00:00.000Z',
      receivedAt: '2026-03-01T00:00:10.000Z'
    }));
    const scope = first.workspaceScopeKey;
    ledger.setEnabled(false);
    ledger.unbindWorkspace(scope);
    fs.writeFileSync(ledger.stateFile, '{corrupt state', 'utf8');
    const recovered = new OfficialAccountLedger({ dataDir: dir });
    assert.equal(recovered.isEnabled(), false, 'disabled state must survive state.json corruption');
    assert.equal(recovered.loadState().enabled, false);
    const recoveredHead = recovered.readHead(scope);
    assert.equal(recoveredHead.unbound_at !== null, true, 'unbound tombstone must survive corruption');
    assert.equal(recovered.getCurrentView(scope), null);
  } finally {
    rmTempDir(dir);
  }
});

test('R03 multi-process concurrent writers and readers preserve all snapshots and valid head', async () => {
  const dir = makeTempDir('-mp');
  try {
    const ledgerModule = path.join(__dirname, '..', 'src', 'lib', 'official-account', 'ledger.js');
    const fixtureModule = path.join(__dirname, 'helpers', 'official-account-fixtures.js');
    const workerScript = `
      const { OfficialAccountLedger } = require(${JSON.stringify(ledgerModule)});
      const { ledgerInput } = require(${JSON.stringify(fixtureModule)});
      const worker = Number(process.env.WORKER_ID);
      const ledger = new OfficialAccountLedger({ dataDir: process.env.LEDGER_DIR });
      for (let i = 0; i < 5; i++) {
        const base = Date.UTC(2026, 3, 1, 0, worker, i);
        const cap = new Date(base).toISOString();
        const recv = new Date(base + 200).toISOString();
        const usageOptions = { dates: [['2026-04-01', 100 + worker * 10 + i]] };
        const res = ledger.appendSnapshot(ledgerInput({ capturedAt: cap, receivedAt: recv, usageOptions }));
        if (!['current', 'duplicate', 'clock_skew_or_replay', 'old_snapshot_replay'].includes(res.status)) {
          throw new Error('unexpected append status ' + res.status);
        }
      }
    `;
    const readerScript = `
      const { OfficialAccountLedger } = require(${JSON.stringify(ledgerModule)});
      const ledger = new OfficialAccountLedger({ dataDir: process.env.LEDGER_DIR });
      for (let i = 0; i < 40; i++) {
        const heads = ledger.listWorkspaces({ includeUnbound: true });
        for (const h of heads) {
          const view = ledger.getCurrentView(h.workspace_scope_key, { now: new Date('2026-04-01T01:00:00Z') });
          if (view && !view.snapshot) throw new Error('invalid view during concurrent read');
        }
      }
    `;
    const run = (script, env) => new Promise((resolve, reject) => {
      const child = childProcess.spawn(process.execPath, ['-e', script], {
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stderr = '';
      child.stderr.on('data', (d) => { stderr += d.toString(); });
      child.on('error', reject);
      child.on('exit', (code) => resolve({ code, stderr }));
    });
    const jobs = [0, 1, 2, 3].map((w) => run(workerScript, { WORKER_ID: String(w), LEDGER_DIR: dir }));
    jobs.push(run(readerScript, { LEDGER_DIR: dir }));
    const results = await Promise.all(jobs);
    for (const r of results) assert.equal(r.code, 0, r.stderr);
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const snapshots = [];
    for (const scopeDir of fs.readdirSync(path.join(dir, 'snapshots'))) {
      const d = path.join(dir, 'snapshots', scopeDir);
      if (!fs.statSync(d).isDirectory()) continue;
      for (const name of fs.readdirSync(d)) {
        if (!name.endsWith('.json')) continue;
        snapshots.push(JSON.parse(fs.readFileSync(path.join(d, name), 'utf8')));
      }
    }
    assert.equal(snapshots.length, 20, 'all 4x5 concurrent snapshots must be retained');
    const sequences = snapshots.map((s) => s.local_sequence);
    assert.equal(new Set(sequences).size, 20, 'sequence numbers must be unique across processes');
    const views = ledger.listWorkspaces();
    assert.equal(views.length, 1);
    const head = views[0];
    const headSnap = snapshots.find((s) => s.snapshot_id === head.current_snapshot_id);
    assert.ok(headSnap, 'head must point to an existing snapshot');
    const maxCaptured = Math.max(...snapshots.map((s) => Date.parse(s.captured_at)));
    assert.equal(Date.parse(headSnap.captured_at), maxCaptured, 'head should select newest captured snapshot');
    assert.ok(ledger.loadState().sequence >= 20);
  } finally {
    rmTempDir(dir);
  }
});

test('R03 controls mirror preserves enabled state across corruption and repairs a corrupt controls file from state', () => {
  const dir = makeTempDir();
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const first = ledger.appendSnapshot(ledgerInput({
      capturedAt: '2026-03-01T00:00:00.000Z',
      receivedAt: '2026-03-01T00:00:10.000Z'
    }));
    const scope = first.workspaceScopeKey;
    fs.writeFileSync(ledger.stateFile, '{corrupt state', 'utf8');
    const afterStateLoss = new OfficialAccountLedger({ dataDir: dir });
    assert.equal(afterStateLoss.isEnabled(), true, 'enabled=true survives state.json corruption');

    ledger.setEnabled(false);
    ledger.unbindWorkspace(scope);
    fs.writeFileSync(ledger.controlsFile, '{corrupt controls', 'utf8');
    const afterControlsLoss = new OfficialAccountLedger({ dataDir: dir });
    assert.equal(afterControlsLoss.isEnabled(), false, 'disabled state falls back to valid state.json');
    assert.notEqual(afterControlsLoss.readHead(scope).unbound_at, null, 'unbound tombstone falls back to valid state.json');
    const repaired = JSON.parse(fs.readFileSync(ledger.controlsFile, 'utf8'));
    assert.equal(repaired.enabled, false);
  } finally {
    rmTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// R04 — ordering/conflict guarantee boundaries.
// ---------------------------------------------------------------------------

test('R04 future client clock beyond small tolerance is rejected as suspect', () => {
  const dir = makeTempDir();
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const first = ledger.appendSnapshot(ledgerInput({
      capturedAt: '2026-04-10T00:00:00.000Z',
      receivedAt: '2026-04-10T00:00:10.000Z'
    }));
    assert.equal(first.status, 'current');
    const future = ledger.appendSnapshot(ledgerInput({
      capturedAt: '2026-04-10T00:02:10.000Z',
      receivedAt: '2026-04-10T00:00:10.000Z',
      usageOptions: { dates: [['2026-04-01', 1000], ['2026-04-02', 9000]] }
    }));
    assert.equal(future.status, 'clock_skew_suspect');
    assert.equal(future.headChanged, false);
  } finally {
    rmTempDir(dir);
  }
});

test('R04 confirmed downward revision uses confirmation time to reject delayed older replay', () => {
  const dir = makeTempDir();
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const first = ledger.appendSnapshot(ledgerInput({
      capturedAt: '2026-05-01T00:00:00.000Z',
      receivedAt: '2026-05-01T00:00:10.000Z',
      usageOptions: { dates: [['2026-04-01', 2000], ['2026-04-02', 3000]] }
    }));
    assert.equal(first.status, 'current');
    const scope = first.workspaceScopeKey;

    const lowerA = ledgerInput({
      capturedAt: '2026-05-01T00:10:00.000Z',
      receivedAt: '2026-05-01T00:10:10.000Z',
      usageOptions: { dates: [['2026-04-01', 1000], ['2026-04-02', 3000]] }
    });
    const pending = ledger.appendSnapshot(lowerA);
    assert.equal(pending.status, 'pending_confirmation');
    const lowerB = ledgerInput({
      capturedAt: '2026-05-01T00:20:00.000Z',
      receivedAt: '2026-05-01T00:20:10.000Z',
      usageOptions: { dates: [['2026-04-01', 1000], ['2026-04-02', 3000]] }
    });
    const confirmed = ledger.appendSnapshot(lowerB);
    assert.equal(confirmed.status, 'revision_confirmed');

    // Delayed stale candidate captured between original lower snapshot and its confirmation time.
    const stale = ledger.appendSnapshot(ledgerInput({
      capturedAt: '2026-05-01T00:15:00.000Z',
      receivedAt: '2026-05-01T00:21:00.000Z',
      usageOptions: { dates: [['2026-04-01', 2500], ['2026-04-02', 3000]] }
    }));
    assert.ok(['old_snapshot_replay', 'clock_skew_or_replay'].includes(stale.status), `unexpected status ${stale.status}`);
    assert.equal(stale.headChanged, false);
    const view = ledger.getCurrentView(scope, { now: new Date('2026-05-01T01:00:00Z') });
    assert.equal(view.snapshot.summary.lifetimeTokens, '4000');
  } finally {
    rmTempDir(dir);
  }
});

test('R04 snapshot/head declare best-effort cross-device ordering guarantee boundary', () => {
  const dir = makeTempDir();
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const first = ledger.appendSnapshot(ledgerInput({
      capturedAt: '2026-05-01T00:00:00.000Z',
      receivedAt: '2026-05-01T00:00:10.000Z'
    }));
    const snap = ledger.readSnapshotById(first.workspaceScopeKey, first.snapshotId);
    assert.equal(snap.cross_device_consistency, 'not_guaranteed_without_server_order');
    const head = ledger.readHead(first.workspaceScopeKey);
    assert.equal(head.cross_device_consistency, 'not_guaranteed_without_server_order');
    assert.equal(head.ordering_certainty, 'server_order_unknown');
  } finally {
    rmTempDir(dir);
  }
});