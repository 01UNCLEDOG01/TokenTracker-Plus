'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const childProcess = require('child_process');
const { OfficialAccountLedger } = require('../src/lib/official-account/ledger');
const { writeJsonAtomicSync } = require('../src/lib/atomic-json');
const { makeTempDir, rmTempDir, ledgerInput } = require('./helpers/official-account-fixtures');

function isLockTimeout(err) {
  return Boolean(
    err &&
    (err.code === 'LOCK_TIMEOUT' ||
      (err.details && err.details.code === 'LOCK_TIMEOUT') ||
      /Timed out waiting for ledger lock/.test(String(err.message || '')))
  );
}

function writeRawLock(ledger, payload, ageMs = 0) {
  fs.writeFileSync(ledger.lockFile, JSON.stringify(payload), 'utf8');
  if (ageMs > 0) {
    const when = new Date(Date.now() - ageMs);
    fs.utimesSync(ledger.lockFile, when, when);
  }
}

function spawnWorker(script, env) {
  return new Promise((resolve) => {
    const child = childProcess.spawn(process.execPath, ['-e', script], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('exit', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

test('B01: a live same-host holder is never stale just because the lock age exceeds the threshold', () => {
  const dir = makeTempDir('tt-oai-b01-live-');
  try {
    const holder = new OfficialAccountLedger({ dataDir: dir, lockStaleMs: 50, lockWaitMs: 60 });
    const nonce = 'live-holder-nonce';
    writeRawLock(holder, {
      schema_version: 'official-account-lock/v1',
      pid: process.pid,
      hostname: os.hostname(),
      createdAt: '2000-01-01T00:00:00.000Z',
      nonce
    }, 24 * 60 * 60 * 1000);
    assert.equal(holder._isLockStale(), false, 'alive PID must not be stale even when mtime is a day old');

    const contender = new OfficialAccountLedger({ dataDir: dir, lockStaleMs: 50, lockWaitMs: 80 });
    assert.throws(() => contender._withLock(() => false), isLockTimeout);
    const contents = JSON.parse(fs.readFileSync(holder.lockFile, 'utf8'));
    assert.equal(contents.nonce, nonce, 'contender must not steal or replace the live lock');
    assert.equal(contents.pid, process.pid);

    // A recovering process with a stale in-memory token must not delete a
    // different live lock through release.
    contender._lockNonce = 'wrong-nonce';
    contender._releaseLock();
    assert.equal(fs.existsSync(holder.lockFile), true);
    assert.equal(JSON.parse(fs.readFileSync(holder.lockFile, 'utf8')).nonce, nonce);

    holder._lockNonce = nonce;
    holder._releaseLock();
    assert.equal(fs.existsSync(holder.lockFile), false);
  } finally {
    rmTempDir(dir);
  }
});

test('B01: an alive holder that pauses past the stale threshold keeps ownership and releases cleanly', async () => {
  const dir = makeTempDir('tt-oai-b01-pause-');
  try {
    const holderScript = `
      const { OfficialAccountLedger } = require(process.env.TT_LEDGER_MODULE);
      const ledger = new OfficialAccountLedger({ dataDir: process.env.TT_LOCK_DIR, lockStaleMs: 40, lockWaitMs: 500 });
      ledger._withLock(() => {
        process.stdout.write('READY\\n');
        const end = Date.now() + 250;
        while (Date.now() < end) {}
      });
      process.stdout.write('DONE\\n');
    `;
    const holder = childProcess.spawn(process.execPath, ['-e', holderScript], {
      env: {
        ...process.env,
        TT_LEDGER_MODULE: path.resolve(__dirname, '../src/lib/official-account/ledger.js'),
        TT_LOCK_DIR: dir
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let holderOut = '';
    let holderErr = '';
    holder.stderr.on('data', (d) => { holderErr += d.toString('utf8'); });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`holder did not become ready: ${holderOut} ${holderErr}`)), 3000);
      holder.stdout.on('data', (d) => {
        holderOut += d.toString('utf8');
        if (holderOut.includes('READY')) {
          clearTimeout(timer);
          resolve();
        }
      });
      holder.on('exit', (code) => {
        if (!holderOut.includes('READY')) {
          clearTimeout(timer);
          reject(new Error(`holder exited early code=${code} ${holderErr}`));
        }
      });
    });
    const contender = new OfficialAccountLedger({ dataDir: dir, lockStaleMs: 40, lockWaitMs: 70 });
    assert.throws(() => contender._withLock(() => {
      assert.fail('contender must not enter while holder is alive');
    }), isLockTimeout);
    const lockDuringHold = JSON.parse(fs.readFileSync(path.join(dir, 'ledger.lock'), 'utf8'));
    assert.notEqual(lockDuringHold.pid, process.pid, 'child holder still owns the lock');
    await new Promise((resolve) => holder.on('exit', resolve));
    assert.equal(holderErr, '');
    assert.match(holderOut, /DONE/);
    assert.equal(fs.existsSync(path.join(dir, 'ledger.lock')), false, 'release removes own lock');
  } finally {
    rmTempDir(dir);
  }
});

test('B01: dead-PID and old-corrupt locks are reclaimed; fresh corrupt lock is not', () => {
  const dir = makeTempDir('tt-oai-b01-stale-');
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir, lockStaleMs: 500, lockWaitMs: 80 });
    writeRawLock(ledger, {
      pid: 2147483647,
      hostname: os.hostname(),
      createdAt: '2020-01-01T00:00:00.000Z',
      nonce: 'dead-pid'
    });
    assert.equal(ledger._isLockStale(), true);
    let ran = false;
    ledger._withLock(() => { ran = true; });
    assert.equal(ran, true);
    assert.throws(() => fs.lstatSync(ledger.lockFile), { code: 'ENOENT' });

    fs.writeFileSync(ledger.lockFile, '{partially-written', { encoding: 'utf8', flag: 'wx' });
    assert.equal(ledger._isLockStale(), false, 'fresh corrupt/partial lock is not stolen');
    assert.throws(() => ledger._withLock(() => false), isLockTimeout);
    const old = new Date(Date.now() - 5000);
    fs.utimesSync(ledger.lockFile, old, old);
    assert.equal(ledger._isLockStale(), true, 'old corrupt lock is reclaimable');
    const reclaimingLedger = new OfficialAccountLedger({ dataDir: dir, lockStaleMs: 40, lockWaitMs: 200 });
    reclaimingLedger._withLock(() => { ran = true; });
    assert.equal(fs.existsSync(ledger.lockFile), false);
  } finally {
    rmTempDir(dir);
  }
});

test('B01: lock is released when the critical section throws', () => {
  const dir = makeTempDir('tt-oai-b01-throw-');
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    assert.throws(() => ledger._withLock(() => { throw new Error('boom'); }), /boom/);
    assert.equal(fs.existsSync(ledger.lockFile), false);
    assert.equal(ledger._lockDepth, 0);
  } finally {
    rmTempDir(dir);
  }
});

test('B01: multi-process contention and stale reclaim never allow double holding', async () => {
  const dir = makeTempDir('tt-oai-b01-multiproc-');
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    writeRawLock(ledger, {
      pid: 2147483647,
      hostname: os.hostname(),
      createdAt: '2020-01-01T00:00:00.000Z',
      nonce: 'stale-for-reclaim'
    }, 60_000);
    const worker = `
      const fs = require('fs');
      const path = require('path');
      const { OfficialAccountLedger } = require(process.env.TT_LEDGER_MODULE);
      const dir = process.env.TT_LOCK_DIR;
      const marker = path.join(dir, 'critical-owner.marker');
      const ledger = new OfficialAccountLedger({ dataDir: dir, lockWaitMs: 15000, lockStaleMs: 50 });
      let acquired = 0;
      let overlap = 0;
      for (let i = 0; i < 12; i += 1) {
        try {
          ledger._withLock(() => {
            try {
              fs.writeFileSync(marker, String(process.pid), { flag: 'wx' });
            } catch (err) {
              if (err && err.code === 'EEXIST') overlap += 1;
              else throw err;
            }
            acquired += 1;
            const until = Date.now() + 2 + (i % 3) * 5;
            while (Date.now() < until) {}
            const owner = fs.readFileSync(marker, 'utf8');
            if (owner !== String(process.pid)) overlap += 1;
            fs.unlinkSync(marker);
          });
        } catch (err) {
          overlap += 1;
          process.stderr.write(String(err && err.stack || err));
        }
      }
      process.stdout.write(JSON.stringify({ acquired, overlap }));
    `;
    const results = await Promise.all(
      Array.from({ length: 4 }, () => spawnWorker(worker, {
        TT_LEDGER_MODULE: path.resolve(__dirname, '../src/lib/official-account/ledger.js'),
        TT_LOCK_DIR: dir
      }))
    );
    let totalAcquired = 0;
    for (const result of results) {
      assert.equal(result.code, 0, result.stderr);
      const parsed = JSON.parse(result.stdout.trim());
      assert.equal(parsed.overlap, 0, 'no double-hold or critical-section overlap');
      assert.equal(parsed.acquired, 12, 'every worker acquired the lock for every iteration');
      totalAcquired += parsed.acquired;
    }
    assert.equal(totalAcquired, 48);
    assert.equal(fs.existsSync(ledger.lockFile), false);
    assert.equal(fs.existsSync(ledger.reclaimLockFile), false);
  } finally {
    rmTempDir(dir);
  }
});

test('B02: disable survives a crash/disk failure between controls and state writes', () => {
  const dir = makeTempDir('tt-oai-b02-disable-');
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    assert.equal(ledger.isEnabled(), true);
    let failStateOnce = true;
    const faulty = new OfficialAccountLedger({
      dataDir: dir,
      atomicWriteJson(filePath, value) {
        if (failStateOnce && filePath === this.stateFile) {
          failStateOnce = false;
          const err = new Error('simulated disk failure before state write');
          err.code = 'EIO';
          throw err;
        }
        writeJsonAtomicSync(filePath, value);
      }
    });
    assert.throws(() => faulty.setEnabled(false), (err) => err.category === 'ledger_io_error');
    assert.equal(failStateOnce, false, 'controls write happened before the failing state write');
    const reopened = new OfficialAccountLedger({ dataDir: dir });
    assert.equal(reopened.isEnabled(), false, 'disabled control must not be resurrected by old state');
    assert.equal(reopened.loadState().control_revision > 0, true);
  } finally {
    rmTempDir(dir);
  }
});

test('B02: unbind survives a crash between controls and state/head updates', () => {
  const dir = makeTempDir('tt-oai-b02-unbind-');
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const first = ledger.appendSnapshot(ledgerInput());
    assert.equal(first.status, 'current');
    const scope = first.workspaceScopeKey;
    let failStateOnce = true;
    const faulty = new OfficialAccountLedger({
      dataDir: dir,
      atomicWriteJson(filePath, value) {
        if (failStateOnce && filePath === this.stateFile) {
          failStateOnce = false;
          const err = new Error('simulated process exit before state write');
          err.code = 'EIO';
          throw err;
        }
        writeJsonAtomicSync(filePath, value);
      }
    });
    assert.throws(() => faulty.unbindWorkspace(scope), (err) => err.category === 'ledger_io_error');
    const reopened = new OfficialAccountLedger({ dataDir: dir });
    assert.equal(reopened.isEnabled(), true);
    assert.equal(reopened.loadState().active_workspace_scope_key, null);
    assert.equal(reopened.getCurrentView(scope), null, 'unbound workspace must stay unbound after recovery');
    assert.equal(reopened.listWorkspaces().length, 0);
    assert.equal(reopened.rebindWorkspace(scope) !== null, true, 'rebind only via explicit action');
  } finally {
    rmTempDir(dir);
  }
});

test('B02: a failed controls write leaves prior state unchanged; state cannot overwrite newer controls', () => {
  const dir = makeTempDir('tt-oai-b02-conflict-');
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    ledger.setEnabled(true);
    let failControls = true;
    const faulty = new OfficialAccountLedger({
      dataDir: dir,
      atomicWriteJson(filePath, value) {
        if (failControls && filePath === this.controlsFile) {
          const err = new Error('simulated controls write failure');
          err.code = 'EIO';
          throw err;
        }
        writeJsonAtomicSync(filePath, value);
      }
    });
    assert.throws(() => faulty.setEnabled(false), (err) => err.category === 'ledger_io_error');
    assert.equal(new OfficialAccountLedger({ dataDir: dir }).isEnabled(), true);

    // Simulate an old writer holding an older control revision while a separate
    // process advanced controls. Saving the stale state must be refused rather
    // than silently overwriting newer controls.
    const writer = new OfficialAccountLedger({ dataDir: dir });
    const staleState = writer.loadState();
    const advanced = new OfficialAccountLedger({ dataDir: dir });
    advanced.setEnabled(false);
    assert.throws(() => writer.saveState(staleState), (err) => err.category === 'ledger_io_error');
    assert.equal(new OfficialAccountLedger({ dataDir: dir }).isEnabled(), false);
  } finally {
    rmTempDir(dir);
  }
});

test('B02: installation identity is anchored and survives state/controls corruption', () => {
  const dir = makeTempDir('tt-oai-b02-install-id-');
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const state = ledger.loadState();
    const installId = state.local_installation_id;
    assert.ok(installId);
    assert.equal(fs.existsSync(ledger.installationFile), true);

    fs.writeFileSync(ledger.stateFile, '{bad', 'utf8');
    fs.writeFileSync(ledger.controlsFile, 'not-json', 'utf8');
    const reopened = new OfficialAccountLedger({ dataDir: dir });
    const recovered = reopened.loadState();
    assert.equal(recovered.local_installation_id, installId, 'installation identity must not change after corruption');
    assert.equal(recovered.enabled, false, 'both control files unreadable => fail closed');
    assert.equal(fs.existsSync(ledger.installationFile), true);
  } finally {
    rmTempDir(dir);
  }
});

test('B02: orphan snapshots without head still rebuild head after control state recovery', () => {
  const dir = makeTempDir('tt-oai-b02-orphan-');
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const first = ledger.appendSnapshot(ledgerInput());
    const scope = first.workspaceScopeKey;
    fs.rmSync(ledger.headFile(scope), { force: true });
    const reopened = new OfficialAccountLedger({ dataDir: dir });
    const view = reopened.getCurrentView(scope, { now: new Date('2026-01-02T01:00:00.000Z') });
    assert.ok(view, 'head rebuilt from immutable snapshot');
    assert.equal(view.snapshot.snapshot_id, first.snapshotId);
  } finally {
    rmTempDir(dir);
  }
});

test('W06 upgrade/rollback: legacy W05-R1 control/state files migrate forward and preserve identity and snapshots', () => {
  const dir = makeTempDir('tt-oai-w06-legacy-');
  try {
    const seed = new OfficialAccountLedger({ dataDir: dir });
    const first = seed.appendSnapshot(ledgerInput());
    const scope = first.workspaceScopeKey;
    const installId = seed.loadState().local_installation_id;
    // Downgrade files to the W05-R1 on-disk shape: no installation anchor and
    // no control_revision field in either file.
    const oldState = JSON.parse(fs.readFileSync(seed.stateFile, 'utf8'));
    const oldControls = JSON.parse(fs.readFileSync(seed.controlsFile, 'utf8'));
    delete oldState.control_revision;
    delete oldControls.control_revision;
    oldState.enabled = false;
    oldState.unbound_workspaces = { [scope]: '2026-01-02T00:00:00.000Z' };
    oldState.active_workspace_scope_key = null;
    oldControls.enabled = false;
    oldControls.unbound_workspaces = { [scope]: '2026-01-02T00:00:00.000Z' };
    oldControls.active_workspace_scope_key = null;
    fs.writeFileSync(seed.stateFile, JSON.stringify(oldState, null, 2));
    fs.writeFileSync(seed.controlsFile, JSON.stringify(oldControls, null, 2));
    fs.rmSync(seed.installationFile, { force: true });

    const upgraded = new OfficialAccountLedger({ dataDir: dir });
    const state = upgraded.loadState();
    assert.equal(state.local_installation_id, installId, 'legacy installation id migrated, not regenerated');
    assert.equal(state.enabled, false);
    assert.equal(state.control_revision, 0);
    assert.equal(upgraded.getCurrentView(scope), null, 'legacy unbind preserved');
    assert.equal(fs.existsSync(upgraded.installationFile), true);

    // Rollback compatibility: files remain schema v2 ledger / v1 controls and
    // a legacy reader ignoring new additive fields can still parse snapshots.
    const rawState = JSON.parse(fs.readFileSync(upgraded.stateFile, 'utf8'));
    const rawControls = JSON.parse(fs.readFileSync(upgraded.controlsFile, 'utf8'));
    assert.equal(rawState.schema_version, 'official-account-ledger/v2');
    assert.equal(rawControls.schema_version, 'official-account-controls/v1');
    const snapshot = upgraded.readSnapshotById(scope, first.snapshotId);
    assert.equal(snapshot.schema_version, 'official-account-usage/v2');
    assert.equal(snapshot.summary.lifetimeTokens, '3500');
    upgraded.rebindWorkspace(scope);
    const view = upgraded.getCurrentView(scope, { now: new Date('2026-01-02T01:00:00.000Z') });
    assert.ok(view);
    assert.equal(view.snapshot.snapshot_id, first.snapshotId);
  } finally {
    rmTempDir(dir);
  }
});

test('B02: multi-process readers and writers observe monotonic control state without torn reads', async () => {
  const dir = makeTempDir('tt-oai-b02-multiproc-');
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    ledger.appendSnapshot(ledgerInput());
    const writer = `
      const { OfficialAccountLedger } = require(process.env.TT_LEDGER_MODULE);
      const ledger = new OfficialAccountLedger({ dataDir: process.env.TT_CONTROL_DIR, lockWaitMs: 15000 });
      for (let i = 0; i < 20; i += 1) ledger.setEnabled(i % 2 === 0);
      process.stdout.write('ok');
    `;
    const reader = `
      const { OfficialAccountLedger } = require(process.env.TT_LEDGER_MODULE);
      const ledger = new OfficialAccountLedger({ dataDir: process.env.TT_CONTROL_DIR, lockWaitMs: 15000 });
      let minRev = Number.MAX_SAFE_INTEGER;
      for (let i = 0; i < 40; i += 1) {
        const state = ledger.loadState();
        if (!Number.isInteger(state.control_revision)) throw new Error('bad revision');
        if (state.control_revision < minRev) minRev = state.control_revision;
        const controls = JSON.parse(require('fs').readFileSync(ledger.controlsFile, 'utf8'));
        if (typeof controls.enabled !== 'boolean') throw new Error('torn controls');
      }
      process.stdout.write(JSON.stringify({ minRev }));
    `;
    const env = {
      TT_LEDGER_MODULE: path.resolve(__dirname, '../src/lib/official-account/ledger.js'),
      TT_CONTROL_DIR: dir
    };
    const results = await Promise.all([
      spawnWorker(writer, env),
      spawnWorker(writer, env),
      spawnWorker(reader, env),
      spawnWorker(reader, env)
    ]);
    for (const result of results) {
      assert.equal(result.code, 0, result.stderr);
    }
    const finalState = new OfficialAccountLedger({ dataDir: dir }).loadState();
    assert.equal(Number.isInteger(finalState.control_revision), true);
    assert.equal(finalState.control_revision >= 30, true);
  } finally {
    rmTempDir(dir);
  }
});

test('B02: unbind and rebind reject unsafe workspace scope keys without mutating controls', () => {
  const dir = makeTempDir('tt-oai-b02-safe-scope-');
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    ledger.appendSnapshot(ledgerInput({ workspaceScopeKey: 'workspace_scope_safe_1' }));
    for (const bad of ['__proto__', 'constructor', 'prototype', 'bad.key', 'bad/slash', 'a'.repeat(129)]) {
      const unbound = ledger.unbindWorkspace(bad);
      assert.equal(unbound.unbound, false);
      assert.equal(unbound.reason, 'scope_invalid');
      assert.equal(ledger.rebindWorkspace(bad), null);
    }
    assert.deepEqual(ledger.loadState().unbound_workspaces, {});
    assert.equal(ledger.unbindWorkspace('workspace_scope_safe_1').unbound, true);
    assert.equal(ledger.loadState().unbound_workspaces.workspace_scope_safe_1 !== undefined, true);
  } finally {
    rmTempDir(dir);
  }
});