'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const { OfficialAccountLedger } = require('../src/lib/official-account/ledger');
const { OfficialAccountAdapter } = require('../src/lib/official-account/adapter');
const {
  makeTempDir,
  rmTempDir,
  ledgerInput,
  syntheticAccountRead,
  syntheticUsage
} = require('./helpers/official-account-fixtures');

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

function withPatchedFs(patches, fn) {
  const originals = new Map();
  for (const [name, patch] of Object.entries(patches)) {
    originals.set(name, fs[name]);
    fs[name] = patch(fs[name]);
  }
  try {
    return fn();
  } finally {
    for (const [name, original] of originals.entries()) {
      fs[name] = original;
    }
  }
}

async function withPatchedFsAsync(patches, fn) {
  const originals = new Map();
  for (const [name, patch] of Object.entries(patches)) {
    originals.set(name, fs[name]);
    fs[name] = patch(fs[name]);
  }
  try {
    return await fn();
  } finally {
    for (const [name, original] of originals.entries()) {
      fs[name] = original;
    }
  }
}

function fsError(code, message = code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function listSnapshotFiles(dir) {
  const snapshotsDir = path.join(dir, 'snapshots');
  const out = [];
  let scopes = [];
  try {
    scopes = fs.readdirSync(snapshotsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch (_) {
    return out;
  }
  for (const scope of scopes.sort()) {
    const scopeDir = path.join(snapshotsDir, scope);
    for (const name of fs.readdirSync(scopeDir).filter((n) => n.endsWith('.json')).sort()) {
      out.push(`${scope}/${name}`);
    }
  }
  return out;
}

function parseJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function runChildLedgerAction(dataDir, action, scopeKey) {
  return new Promise((resolve, reject) => {
    const script = `
      const { OfficialAccountLedger } = require(process.env.TT_LEDGER_MODULE);
      try {
        const ledger = new OfficialAccountLedger({ dataDir: process.env.TT_DATA_DIR, lockWaitMs: 5000 });
        const action = process.env.TT_ACTION;
        const result = action === 'disable'
          ? ledger.setEnabled(false)
          : ledger.unbindWorkspace(process.env.TT_SCOPE_KEY);
        process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n');
      } catch (err) {
        process.stderr.write(String((err && err.stack) || err) + '\\n');
        process.exit(1);
      }
    `;
    const child = childProcess.spawn(process.execPath, ['-e', script], {
      env: {
        ...process.env,
        TT_LEDGER_MODULE: path.resolve(__dirname, '../src/lib/official-account/ledger.js'),
        TT_DATA_DIR: dataDir,
        TT_ACTION: action,
        TT_SCOPE_KEY: scopeKey || ''
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code !== 0) {
        reject(new Error(`child ${action} failed code=${code}: ${stderr}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout.split(/\r?\n/).filter(Boolean)[0]));
      } catch (err) {
        reject(new Error(`child ${action} returned invalid JSON: ${stdout} ${stderr}`));
      }
    });
  });
}

function makeBlockingAdapter(dataDir, control, raw) {
  const ledger = new OfficialAccountLedger({ dataDir });
  const adapter = new OfficialAccountAdapter({
    ledger,
    now: () => new Date('2026-12-17T00:00:00.000Z'),
    discoverBinaryImpl: () => ({ selected: { kind: 'npm-cli', version: '0.0.0-test', path: 'C:\\fake\\codex.exe' } }),
    clientFactory: () => ({
      executableKind: 'npm-cli',
      clientVersion: '0.0.0-test',
      async readAccountAndUsage() {
        control.started.resolve();
        await control.release.promise;
        return raw;
      }
    }),
    sleep: async () => {},
    retryOptions: { maxAttempts: 1 }
  });
  return { ledger, adapter };
}

function newerRawPayload() {
  return {
    account: syntheticAccountRead(),
    accountConfirm: syntheticAccountRead(),
    usage: syntheticUsage({ dates: [['2026-01-01', 1000], ['2026-01-02', 2500], ['2026-01-03', 9000]] }),
    metadata: {
      initializeUserAgentPresent: true,
      finishedAtMs: Date.parse('2026-01-04T00:00:00.000Z')
    }
  };
}

function assertAnchorFailure(err) {
  assert.equal(err && err.category, 'ledger_io_error');
  assert.equal(err && err.details && err.details.code, 'INSTALLATION_ANCHOR_PERSIST_FAILED');
  return true;
}

test('P1-01: installation anchor persistence failures fail closed and write no snapshot', () => {
  const modes = [
    {
      name: 'permission denied on anchor temp write',
      patches: {
        writeFileSync: (orig) => (target, data, options) => {
          if (typeof target === 'string' && target.includes('installation.json')) throw fsError('EACCES');
          return orig(target, data, options);
        }
      }
    },
    {
      name: 'read-only filesystem on anchor write',
      patches: {
        writeFileSync: (orig) => (target, data, options) => {
          if (typeof target === 'string' && target.includes('installation.json')) throw fsError('EROFS');
          return orig(target, data, options);
        }
      }
    },
    {
      name: 'fallback exclusive write fails after hard-link unavailable',
      patches: {
        linkSync: (orig) => (src, dest) => {
          if (typeof dest === 'string' && dest.endsWith('installation.json')) throw fsError('EPERM');
          return orig(src, dest);
        },
        writeFileSync: (orig) => (target, data, options) => {
          if (typeof target === 'number') throw fsError('ENOSPC');
          return orig(target, data, options);
        }
      }
    },
    {
      name: 'fallback exclusive write throws EACCES',
      patches: {
        linkSync: (orig) => (src, dest) => {
          if (typeof dest === 'string' && dest.endsWith('installation.json')) throw fsError('EPERM');
          return orig(src, dest);
        },
        openSync: (orig) => (target, flags, mode) => {
          if (typeof target === 'string' && target.endsWith('installation.json')) throw fsError('EACCES');
          return orig(target, flags, mode);
        }
      }
    }
  ];

  for (const mode of modes) {
    const dir = makeTempDir('tt-oai-p101-');
    try {
      const ledger = new OfficialAccountLedger({ dataDir: dir });
      withPatchedFs(mode.patches, () => {
        assert.throws(() => ledger.appendSnapshot(ledgerInput()), (err) => {
          assertAnchorFailure(err);
          return true;
        }, mode.name);
      });
      assert.equal(fs.existsSync(ledger.installationFile), false, `${mode.name}: no partial anchor may remain`);
      assert.deepEqual(listSnapshotFiles(dir), [], `${mode.name}: no snapshot may be written`);
      assert.equal(fs.existsSync(ledger.headsDir) && fs.readdirSync(ledger.headsDir).length, 0,
        `${mode.name}: no head may be written`);

      // Once persistence is possible again, normal first install must work.
      const ok = ledger.appendSnapshot(ledgerInput());
      assert.equal(ok.status, 'current');
      assert.equal(fs.existsSync(ledger.installationFile), true);
      const anchor = parseJsonFile(ledger.installationFile);
      assert.equal(anchor.local_installation_id, ledger.loadState().local_installation_id);
    } finally {
      rmTempDir(dir);
    }
  }
});

test('P1-01: anchor loss with unwritable anchor preserves existing history and identity', () => {
  const dir = makeTempDir('tt-oai-p101-history-');
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const first = ledger.appendSnapshot(ledgerInput({
      capturedAt: '2026-01-02T00:00:00.000Z',
      receivedAt: '2026-01-02T00:00:10.000Z'
    }));
    const scope = first.workspaceScopeKey;
    const originalAnchor = parseJsonFile(ledger.installationFile);
    const snapshotFilesBefore = listSnapshotFiles(dir);
    const headBefore = fs.readFileSync(ledger.headFile(scope), 'utf8');
    const stateBefore = fs.readFileSync(ledger.stateFile, 'utf8');
    const controlsBefore = fs.readFileSync(ledger.controlsFile, 'utf8');

    fs.rmSync(ledger.installationFile, { force: true });
    const nextInput = ledgerInput({
      capturedAt: '2026-01-03T00:00:00.000Z',
      receivedAt: '2026-01-03T00:00:10.000Z',
      usageOptions: { dates: [['2026-01-01', 1000], ['2026-01-02', 2500], ['2026-01-03', 8000]] }
    });
    withPatchedFs({
      writeFileSync: (orig) => (target, data, options) => {
        if (typeof target === 'string' && target.includes('installation.json')) throw fsError('EACCES');
        return orig(target, data, options);
      }
    }, () => {
      assert.throws(() => ledger.appendSnapshot(nextInput), assertAnchorFailure);
      assert.throws(() => ledger.loadState(), assertAnchorFailure);
    });

    assert.equal(fs.existsSync(ledger.installationFile), false);
    assert.deepEqual(listSnapshotFiles(dir), snapshotFilesBefore, 'existing snapshots must be preserved without additions');
    assert.equal(fs.readFileSync(ledger.headFile(scope), 'utf8'), headBefore, 'head must not change');
    assert.equal(fs.readFileSync(ledger.stateFile, 'utf8'), stateBefore, 'state must not change');
    assert.equal(fs.readFileSync(ledger.controlsFile, 'utf8'), controlsBefore, 'controls must not change');

    // Restore writability: fallback identity from state is persisted unchanged and history remains readable.
    const reopened = new OfficialAccountLedger({ dataDir: dir });
    const state = reopened.loadState();
    assert.equal(state.local_installation_id, originalAnchor.local_installation_id);
    assert.equal(parseJsonFile(reopened.installationFile).local_installation_id, originalAnchor.local_installation_id);
    const view = reopened.getCurrentView(scope, { now: new Date('2026-01-02T01:00:00Z') });
    assert.ok(view);
    assert.equal(view.snapshot.snapshot_id, first.snapshotId);
    assert.equal(view.snapshot.summary.lifetimeTokens, '3500');
  } finally {
    rmTempDir(dir);
  }
});

test('P1-01: adapter sync fails closed on anchor persistence failure and preserves history', async () => {
  const dir = makeTempDir('tt-oai-p101-adapter-');
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const first = ledger.appendSnapshot(ledgerInput({
      capturedAt: '2026-01-02T00:00:00.000Z',
      receivedAt: '2026-01-02T00:00:10.000Z'
    }));
    const scope = first.workspaceScopeKey;
    const snapshotFilesBefore = listSnapshotFiles(dir);
    const headBefore = fs.readFileSync(ledger.headFile(scope), 'utf8');
    const adapter = new OfficialAccountAdapter({
      ledger,
      now: () => new Date('2026-12-17T00:00:00.000Z'),
      discoverBinaryImpl: () => ({ selected: { kind: 'npm-cli', version: '0.0.0-test', path: 'C:\\fake\\codex.exe' } }),
      clientFactory: () => ({
        executableKind: 'npm-cli',
        clientVersion: '0.0.0-test',
        async readAccountAndUsage() { return newerRawPayload(); }
      }),
      sleep: async () => {},
      retryOptions: { maxAttempts: 1 }
    });
    fs.rmSync(ledger.installationFile, { force: true });
    let result;
    await withPatchedFsAsync({
      writeFileSync: (orig) => (target, data, options) => {
        if (typeof target === 'string' && target.includes('installation.json')) throw fsError('EROFS');
        return orig(target, data, options);
      }
    }, async () => {
      result = await adapter.sync();
    });
    assert.equal(result.ok, false);
    assert.equal(result.error.category, 'ledger_io_error');
    assert.equal(result.error.details && result.error.details.code, 'INSTALLATION_ANCHOR_PERSIST_FAILED');
    assert.deepEqual(listSnapshotFiles(dir), snapshotFilesBefore);
    assert.equal(fs.readFileSync(ledger.headFile(scope), 'utf8'), headBefore);
    assert.equal(fs.existsSync(ledger.installationFile), false);
  } finally {
    rmTempDir(dir);
  }
});

test('P1-02: cross-process disable during in-flight read refuses late snapshot and keeps control state', async () => {
  const dir = makeTempDir('tt-oai-p102-disable-');
  try {
    const seedLedger = new OfficialAccountLedger({ dataDir: dir });
    const first = seedLedger.appendSnapshot(ledgerInput({
      capturedAt: '2026-01-02T00:00:00.000Z',
      receivedAt: '2026-01-02T00:00:10.000Z'
    }));
    const scope = first.workspaceScopeKey;
    const snapshotFilesBefore = listSnapshotFiles(dir);
    const headFile = seedLedger.headFile(scope);
    const headBefore = fs.readFileSync(headFile, 'utf8');

    const control = { started: deferred(), release: deferred() };
    const { ledger: ledgerA, adapter: adapterA } = makeBlockingAdapter(dir, control, newerRawPayload());
    const syncPromise = adapterA.sync();
    await control.started.promise;

    const child = await runChildLedgerAction(dir, 'disable');
    assert.equal(child.ok, true);
    assert.equal(child.result.enabled, false);
    const stateAfterDisable = parseJsonFile(seedLedger.stateFile);
    assert.equal(stateAfterDisable.enabled, false);

    control.release.resolve();
    const result = await syncPromise;
    assert.equal(result.ok, false);
    assert.equal(result.discarded, true);
    assert.equal(result.error.category, 'disabled');

    assert.deepEqual(listSnapshotFiles(dir), snapshotFilesBefore, 'late read must not add a snapshot');
    assert.equal(fs.readFileSync(headFile, 'utf8'), headBefore, 'late read must not change head or last_success');
    const stateAfter = parseJsonFile(seedLedger.stateFile);
    assert.equal(stateAfter.enabled, false, 'late read must not restore enabled');
    assert.equal(stateAfter.active_workspace_scope_key, null, 'late read must not claim active workspace');
    assert.equal(adapterA._activeWorkspaceKey, null);
    assert.equal(ledgerA.isEnabled(), false);

    // Re-enable: previously committed history stays intact.
    const reopenLedger = new OfficialAccountLedger({ dataDir: dir });
    reopenLedger.setEnabled(true);
    const view = reopenLedger.getCurrentView(scope, { now: new Date('2026-01-02T01:00:00Z') });
    assert.ok(view);
    assert.equal(view.snapshot.snapshot_id, first.snapshotId);
    assert.equal(view.snapshot.summary.lifetimeTokens, '3500');
  } finally {
    rmTempDir(dir);
  }
});

test('P1-02: cross-process unbind during in-flight read does not alter unbound head or attribution', async () => {
  const dir = makeTempDir('tt-oai-p102-unbind-');
  try {
    const seedLedger = new OfficialAccountLedger({ dataDir: dir });
    const first = seedLedger.appendSnapshot(ledgerInput({
      capturedAt: '2026-01-02T00:00:00.000Z',
      receivedAt: '2026-01-02T00:00:10.000Z'
    }));
    const scope = first.workspaceScopeKey;
    const snapshotFilesBefore = listSnapshotFiles(dir);
    const headFile = seedLedger.headFile(scope);

    const control = { started: deferred(), release: deferred() };
    const { ledger: ledgerA, adapter: adapterA } = makeBlockingAdapter(dir, control, newerRawPayload());
    const syncPromise = adapterA.sync();
    await control.started.promise;

    const child = await runChildLedgerAction(dir, 'unbind', scope);
    assert.equal(child.ok, true);
    assert.equal(child.result.unbound, true);
    const headAfterUnbind = fs.readFileSync(headFile, 'utf8');
    assert.notEqual(parseJsonFile(headFile).unbound_at, null);

    control.release.resolve();
    const result = await syncPromise;
    assert.equal(result.ok, true);
    assert.equal(result.status, 'unbound_ignored');
    assert.equal(result.headChanged, false);

    assert.deepEqual(listSnapshotFiles(dir), snapshotFilesBefore, 'late read must not add a snapshot under unbound scope');
    assert.equal(fs.readFileSync(headFile, 'utf8'), headAfterUnbind, 'unbound head must not change');
    const stateAfter = parseJsonFile(seedLedger.stateFile);
    assert.equal(stateAfter.active_workspace_scope_key, null, 'late read must not claim unbound workspace');
    assert.equal(stateAfter.unbound_workspaces[scope] !== undefined, true, 'unbound tombstone must remain');
    assert.equal(adapterA.listViews().length, 0);
    assert.equal(adapterA._activeWorkspaceKey, null);

    // Rebinding restores only the previously committed history; late read was not attached.
    const reopenLedger = new OfficialAccountLedger({ dataDir: dir });
    const rebound = reopenLedger.rebindWorkspace(scope);
    assert.ok(rebound);
    const view = reopenLedger.getCurrentView(scope, { now: new Date('2026-01-02T01:00:00Z') });
    assert.ok(view);
    assert.equal(view.snapshot.snapshot_id, first.snapshotId);
    assert.equal(view.snapshot.summary.lifetimeTokens, '3500');
    assert.deepEqual(listSnapshotFiles(dir), snapshotFilesBefore);
  } finally {
    rmTempDir(dir);
  }
});