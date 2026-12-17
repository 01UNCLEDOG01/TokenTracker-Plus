'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { SessionProvenanceStore } = require('../src/lib/official-account/provenance-store');

test('W07 store rejects symlinked provenance files on every platform', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-oai-w07-symlink-'));
  try {
    const dataDir = path.join(root, 'tracker', 'official-account');
    fs.mkdirSync(dataDir, { recursive: true });
    const target = path.join(root, 'outside.txt');
    fs.writeFileSync(target, '{"schema_version":"official-account-session-provenance/v1"}\n', 'utf8');
    const link = path.join(dataDir, 'session-provenance.jsonl');
    try {
      fs.symlinkSync(target, link, 'file');
    } catch (error) {
      // Windows without symlink privilege cannot create the fixture; POSIX and
      // elevated Windows always exercise the rejection path.
      if (process.platform === 'win32' && error && ['EPERM', 'EACCES', 'UNKNOWN', 'EBADF', 'ENOTSUP'].includes(error.code)) return;
      throw error;
    }
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    const store = new SessionProvenanceStore({ dataDir });
    const rows = store.readAll();
    assert.equal(rows instanceof Map ? rows.size : rows.length, 0);
    assert.equal(fs.readFileSync(target, 'utf8').includes('session-provenance'), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});