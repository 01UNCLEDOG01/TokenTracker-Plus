'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { test } = require('node:test');

const {
  appendJsonlLines,
  isLockCreateContentionError,
  readJsonlFile,
  readTextFileNoFollow,
  sleepSync,
  withExclusiveLockSync,
} = require('../src/lib/official-account/append-only-store');

const STORE_MODULE = path.resolve(__dirname, '../src/lib/official-account/append-only-store.js');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function lockPayload(nonce, pid = process.pid) {
  return JSON.stringify({
    schema_version: 'official-account-provenance-lock/v1',
    pid,
    hostname: os.hostname(),
    nonce,
    created_at: new Date().toISOString(),
  });
}

function runChildLock(lockPath, counterPath) {
  const script = `
    const fs = require('node:fs');
    const { withExclusiveLockSync, sleepSync } = require(${JSON.stringify(STORE_MODULE)});
    withExclusiveLockSync(${JSON.stringify(lockPath)}, () => {
      const current = Number(fs.readFileSync(${JSON.stringify(counterPath)}, 'utf8')) || 0;
      sleepSync(20);
      fs.writeFileSync(${JSON.stringify(counterPath)}, String(current + 1));
    }, { timeoutMs: 8000, staleMs: 50 });
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], { stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`child_exit_${code}`))));
  });
}

test('W07 storage hardening: readTextFileNoFollow verifies bigint file identity and fails closed on symlink/mismatch/errors', () => {
  const dir = tempDir('tt-oai-w07-read-identity-');
  const originalLstat = fs.lstatSync;
  try {
    const filePath = path.join(dir, 'evidence.txt');
    fs.writeFileSync(filePath, 'trusted\n', 'utf8');
    assert.equal(readTextFileNoFollow(filePath), 'trusted\n');
    assert.equal(readTextFileNoFollow(path.join(dir, 'missing.txt')), null);
    assert.equal(readTextFileNoFollow(dir), null);

    const fakeSymlink = { isFile: () => false, isSymbolicLink: () => true, dev: 0n, ino: 0n };
    fs.lstatSync = (target, options) => (target === filePath ? fakeSymlink : originalLstat(target, options));
    assert.equal(readTextFileNoFollow(filePath), null);

    const fakeMismatch = { isFile: () => true, isSymbolicLink: () => false, dev: 1n, ino: 1n };
    fs.lstatSync = (target, options) => (target === filePath ? fakeMismatch : originalLstat(target, options));
    assert.equal(readTextFileNoFollow(filePath), null);

    fs.lstatSync = () => { throw Object.assign(new Error('unknown'), { code: 'UNKNOWN' }); };
    assert.equal(readTextFileNoFollow(filePath), null);
  } finally {
    fs.lstatSync = originalLstat;
    rmDir(dir);
  }
});

test('W07 storage hardening: appendJsonlLines uses one verified regular-file descriptor and rejects symlink/identity mismatch before writing', () => {
  const dir = tempDir('tt-oai-w07-append-identity-');
  const originalLstat = fs.lstatSync;
  try {
    const filePath = path.join(dir, 'append.jsonl');
    fs.writeFileSync(filePath, '{"a":1}\n', 'utf8');

    const fakeSymlink = { isFile: () => false, isSymbolicLink: () => true, dev: 0n, ino: 0n };
    fs.lstatSync = (target, options) => (target === filePath ? fakeSymlink : originalLstat(target, options));
    assert.throws(
      () => appendJsonlLines(filePath, [{ b: 2 }]),
      (error) => error && error.code === 'PROVENANCE_STORE_UNSAFE_PATH'
    );
    assert.equal(fs.readFileSync(filePath, 'utf8'), '{"a":1}\n');

    const fakeMismatch = { isFile: () => true, isSymbolicLink: () => false, dev: 1n, ino: 1n };
    fs.lstatSync = (target, options) => (target === filePath ? fakeMismatch : originalLstat(target, options));
    assert.throws(
      () => appendJsonlLines(filePath, [{ b: 2 }]),
      (error) => error && error.code === 'PROVENANCE_STORE_UNSAFE_PATH'
    );
    assert.equal(fs.readFileSync(filePath, 'utf8'), '{"a":1}\n');

    fs.lstatSync = originalLstat;
    appendJsonlLines(filePath, [{ b: 2 }]);
    assert.deepEqual(readJsonlFile(filePath), [{ a: 1 }, { b: 2 }]);

    const newFilePath = path.join(dir, 'created.jsonl');
    appendJsonlLines(newFilePath, [{ first: true }]);
    assert.deepEqual(readJsonlFile(newFilePath), [{ first: true }]);
  } finally {
    fs.lstatSync = originalLstat;
    rmDir(dir);
  }
});

test('W07 lock hardening: fresh dead same-host holder and crashed reclaim guard are reclaimed immediately', () => {
  const dir = tempDir('tt-oai-w07-lock-crash-');
  try {
    const lockPath = path.join(dir, 'store.lock');
    const guardPath = `${lockPath}.reclaim`;
    fs.writeFileSync(lockPath, lockPayload('dead-fresh', 2147483647), 'utf8');
    fs.writeFileSync(guardPath, JSON.stringify({
      schema_version: 'official-account-provenance-lock-guard/v1',
      pid: 2147483647,
      hostname: os.hostname(),
      nonce: 'dead-guard',
      created_at: new Date().toISOString(),
    }), 'utf8');
    const startedAt = Date.now();
    const value = withExclusiveLockSync(lockPath, () => 'entered', { timeoutMs: 500, staleMs: 60000 });
    assert.equal(value, 'entered');
    assert.ok(Date.now() - startedAt < 500, 'dead same-host holder should not wait for staleMs');
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.existsSync(guardPath), false);
    assert.equal(fs.readdirSync(dir).filter((name) => name.includes('.stale.')).length, 0);
  } finally {
    rmDir(dir);
  }
});

test('W07 lock hardening: concurrent reclaimers remain mutually exclusive and leave no lock or guard residue', async () => {
  const dir = tempDir('tt-oai-w07-lock-race-');
  try {
    const lockPath = path.join(dir, 'store.lock');
    const counterPath = path.join(dir, 'counter.txt');
    fs.writeFileSync(lockPath, lockPayload('dead-stale', 2147483647), 'utf8');
    fs.writeFileSync(counterPath, '0', 'utf8');
    await Promise.all([0, 1, 2, 3].map(() => runChildLock(lockPath, counterPath)));
    assert.equal(fs.readFileSync(counterPath, 'utf8'), '4');
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.existsSync(`${lockPath}.reclaim`), false);
    assert.equal(fs.readdirSync(dir).filter((name) => name.includes('.stale.')).length, 0);
  } finally {
    rmDir(dir);
  }
});

test('W07 lock hardening: release never deletes a replacement lock with a different nonce', () => {
  const dir = tempDir('tt-oai-w07-lock-release-');
  try {
    const lockPath = path.join(dir, 'store.lock');
    withExclusiveLockSync(lockPath, () => {
      fs.unlinkSync(lockPath);
      fs.writeFileSync(lockPath, lockPayload('replacement-holder'), 'utf8');
    }, { timeoutMs: 200, staleMs: 50 });
    assert.equal(fs.existsSync(lockPath), true);
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).nonce, 'replacement-holder');
    fs.unlinkSync(lockPath);
  } finally {
    rmDir(dir);
  }
});

test('W07 lock hardening: isLockCreateContentionError limits EPERM/EACCES/EBUSY retries to win32', () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    assert.equal(isLockCreateContentionError({ code: 'EEXIST' }, platform), true);
    assert.equal(isLockCreateContentionError({ code: 'EROFS' }, platform), false);
    assert.equal(isLockCreateContentionError({ code: 'ENOENT' }, platform), false);
    assert.equal(isLockCreateContentionError(null, platform), false);
  }
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    assert.equal(isLockCreateContentionError({ code }, 'win32'), true, `${code} on win32`);
    assert.equal(isLockCreateContentionError({ code }, 'darwin'), false, `${code} on darwin`);
    assert.equal(isLockCreateContentionError({ code }, 'linux'), false, `${code} on linux`);
  }
});

test('W07 lock hardening: win32 retries transient EPERM/EACCES/EBUSY on lock open, fails closed on permanent EPERM, and POSIX fails fast', () => {
  const dir = tempDir('tt-oai-w07-lock-win32-');
  const originalOpenSync = fs.openSync;
  try {
    const lockPath = path.join(dir, 'store.lock');
    // 1) Transient EPERM -> EACCES -> EBUSY -> success on win32.
    const transientCodes = ['EPERM', 'EACCES', 'EBUSY'];
    let transientCalls = 0;
    fs.openSync = (target, flags, mode) => {
      if (target === lockPath && flags === 'wx' && transientCalls < transientCodes.length) {
        const code = transientCodes[transientCalls];
        transientCalls += 1;
        throw Object.assign(new Error(`transient ${code}`), { code });
      }
      return originalOpenSync(target, flags, mode);
    };
    const result = withExclusiveLockSync(lockPath, () => 'entered-after-transient', {
      platform: 'win32',
      timeoutMs: 500,
    });
    assert.equal(result, 'entered-after-transient');
    assert.equal(transientCalls, 3);
    assert.equal(fs.existsSync(lockPath), false);

    // 2) Permanent EPERM on win32 (never sees EEXIST) fails closed with EPERM.
    let permCalls = 0;
    fs.openSync = (target, flags, mode) => {
      if (target === lockPath && flags === 'wx') {
        permCalls += 1;
        throw Object.assign(new Error('permanent EPERM'), { code: 'EPERM' });
      }
      return originalOpenSync(target, flags, mode);
    };
    assert.throws(
      () => withExclusiveLockSync(lockPath, () => 'never', { platform: 'win32', timeoutMs: 30 }),
      (error) => error && error.code === 'EPERM'
    );
    assert.ok(permCalls >= 2, `expected retry before failing closed, saw ${permCalls} attempt(s)`);

    // 3) POSIX fails fast on EPERM without retrying.
    let posixCalls = 0;
    fs.openSync = (target, flags, mode) => {
      if (target === lockPath && flags === 'wx') {
        posixCalls += 1;
        throw Object.assign(new Error('posix EPERM'), { code: 'EPERM' });
      }
      return originalOpenSync(target, flags, mode);
    };
    assert.throws(
      () => withExclusiveLockSync(lockPath, () => 'never', { platform: 'darwin', timeoutMs: 500 }),
      (error) => error && error.code === 'EPERM'
    );
    assert.equal(posixCalls, 1);
  } finally {
    fs.openSync = originalOpenSync;
    rmDir(dir);
  }
});