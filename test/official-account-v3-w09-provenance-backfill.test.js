'use strict';

/**
 * TT-OAI-V3 W09: isolated provenance backfill concurrency lock, file identity
 * protection, append transaction, conflict abort and rollback drills.
 *
 * All tests run against temporary isolated live directories; production
 * provenance/queue/cursor files are never touched.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { accountAliasFor } = require('../src/lib/official-account/provenance');
const {
  runProvenanceBackfill,
  snapshotFileHashes,
  readVerifiedTarget,
  appendVerifiedTarget,
  commitStagedProvenanceDelta,
  PROVENANCE_TARGET_FILES,
  BACKFILL_LOCK_FILE
} = require('../src/lib/official-account/provenance-backfill');

const OWN_ACCOUNT_ID = '8f1c2b40-1111-4222-8333-444455556666';
const OWN_ALIAS = accountAliasFor(OWN_ACCOUNT_ID);
const SESSION_ID = '11111111-2222-4333-8444-555555555555';

function usage(total) {
  return {
    input_tokens: total,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: total
  };
}

function writeRollout(codexHome, sessionId = SESSION_ID) {
  const dir = path.join(codexHome, 'sessions', '2026', '12', '05');
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `rollout-2026-12-05T00-00-00-${sessionId}.jsonl`);
  const meta = JSON.stringify({
    type: 'session_meta',
    timestamp: '2026-12-05T00:00:00.000Z',
    payload: {
      timestamp: '2026-12-05T00:00:00.000Z',
      id: sessionId,
      session_id: sessionId,
      model_provider: 'openai',
      creator_account_id: OWN_ACCOUNT_ID,
      cwd: '/tmp/demo',
      account_scoped: true
    }
  });
  const tokens = JSON.stringify({
    type: 'event_msg',
    timestamp: '2026-12-05T01:00:00.000Z',
    payload: {
      type: 'token_count',
      info: { last_token_usage: usage(100), total_token_usage: usage(100) }
    }
  });
  fs.writeFileSync(filePath, `${meta}\n${tokens}\n`, 'utf8');
  return filePath;
}

function makeIsolatedEnv(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const codexHome = path.join(root, 'codex');
  fs.mkdirSync(codexHome, { recursive: true });
  const dataDir = path.join(root, 'tracker', 'official-account');
  fs.mkdirSync(dataDir, { recursive: true });
  const queuePath = path.join(root, 'tracker', 'queue.jsonl');
  const cursorsPath = path.join(root, 'tracker', 'cursors.json');
  const statePath = path.join(dataDir, 'state.json');
  fs.writeFileSync(queuePath, '{"rows":[]}\n');
  fs.writeFileSync(cursorsPath, '{"version":1}\n');
  fs.writeFileSync(statePath, '{"last_sync":"2026-12-05T00:00:00.000Z"}\n');
  return {
    root,
    codexHome,
    dataDir,
    queuePath,
    cursorsPath,
    statePath,
    protectedFiles: [queuePath, cursorsPath],
    rolloutPath: writeRollout(codexHome),
    cleanup: () => {
      try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
    }
  };
}

function backfillOptions(env, overrides = {}) {
  return {
    dataDir: env.dataDir,
    rolloutFiles: [env.rolloutPath],
    codexHome: env.codexHome,
    officialAccountAlias: OWN_ALIAS,
    apply: true,
    protectedFiles: env.protectedFiles,
    now: () => new Date('2026-12-06T00:00:00.000Z'),
    ...overrides
  };
}

function readLines(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean);
}

test('W09 backfill apply commits under lock, verifies target identities and leaves protected files untouched', async () => {
  const env = makeIsolatedEnv('tt-oai-w09-backfill-apply-');
  try {
    const beforeProtected = snapshotFileHashes(env.protectedFiles, env.dataDir);
    const report = await runProvenanceBackfill(backfillOptions(env, {
      lockOptions: { timeoutMs: 500, staleMs: 5000 }
    }));
    assert.equal(report.aborted, false, JSON.stringify(report));
    assert.equal(report.transaction.committed, true);
    assert.equal(report.transaction.rolled_back, false);
    assert.equal(report.appended['session-provenance.jsonl'], 1);
    assert.equal(report.appended['codex-provenance-usage.jsonl'], 1);
    assert.equal(report.appended['provider-profile-snapshots.jsonl'], 0);
    assert.deepEqual(report.transaction.appended_targets.map((t) => t.name), [
      'session-provenance.jsonl',
      'codex-provenance-usage.jsonl'
    ]);
    assert.equal(report.protected_files_unchanged, true);
    assert.equal(report.target_identities_before['session-provenance.jsonl'].exists, false);
    assert.equal(report.target_identities_after['session-provenance.jsonl'].exists, true);
    assert.equal(report.target_identities_after['codex-provenance-usage.jsonl'].exists, true);
    assert.equal(readLines(path.join(env.dataDir, 'session-provenance.jsonl')).length, 1);
    assert.equal(readLines(path.join(env.dataDir, 'codex-provenance-usage.jsonl')).length, 1);
    assert.equal(fs.existsSync(path.join(env.dataDir, BACKFILL_LOCK_FILE)), false);
    for (const name of PROVENANCE_TARGET_FILES) {
      assert.equal(fs.existsSync(path.join(env.dataDir, `${name}.lock`)), false);
    }
    assert.deepEqual(snapshotFileHashes(env.protectedFiles, env.dataDir), beforeProtected);
    assert.equal(fs.readFileSync(env.queuePath, 'utf8'), '{"rows":[]}\n');
    assert.equal(fs.readFileSync(env.cursorsPath, 'utf8'), '{"version":1}\n');
    assert.equal(fs.readFileSync(env.statePath, 'utf8'), '{"last_sync":"2026-12-05T00:00:00.000Z"}\n');
  } finally {
    env.cleanup();
  }
});

test('W09 backfill concurrency lock: an active backfill lock makes apply abort without touching live targets', async () => {
  const env = makeIsolatedEnv('tt-oai-w09-backfill-lock-');
  try {
    const lockPath = path.join(env.dataDir, BACKFILL_LOCK_FILE);
    fs.writeFileSync(lockPath, JSON.stringify({
      schema_version: 'official-account-provenance-lock/v1',
      pid: process.pid,
      hostname: os.hostname(),
      nonce: 'active-w09-lock',
      created_at: new Date().toISOString()
    }));
    const beforeProtected = snapshotFileHashes(env.protectedFiles, env.dataDir);
    const report = await runProvenanceBackfill(backfillOptions(env, {
      lockOptions: { timeoutMs: 30, staleMs: 1000 }
    }));
    assert.equal(report.aborted, true);
    assert.equal(report.reason, 'provenance_store_lock_timeout');
    assert.equal(report.transaction, null);
    assert.equal(fs.existsSync(lockPath), true, 'helper must not delete a live lock it did not own');
    for (const name of PROVENANCE_TARGET_FILES) {
      assert.equal(fs.existsSync(path.join(env.dataDir, name)), false);
    }
    assert.deepEqual(snapshotFileHashes(env.protectedFiles, env.dataDir), beforeProtected);
    fs.unlinkSync(lockPath);
  } finally {
    env.cleanup();
  }
});

test('W09 backfill append transaction: failure on a later target rolls back earlier appends to exact baseline bytes', async () => {
  const env = makeIsolatedEnv('tt-oai-w09-backfill-rollback-');
  try {
    const sessionPath = path.join(env.dataDir, 'session-provenance.jsonl');
    const usagePath = path.join(env.dataDir, 'codex-provenance-usage.jsonl');
    const baselineSession = '{"baseline":"keep-me"}\n';
    fs.writeFileSync(sessionPath, baselineSession, 'utf8');
    const baselineHash = snapshotFileHashes([sessionPath], env.dataDir)[sessionPath];
    let calls = 0;
    const report = await runProvenanceBackfill(backfillOptions(env, {
      appendTargetImpl: (args) => {
        calls += 1;
        if (calls === 2) throw new Error('injected_append_failure');
        return appendVerifiedTarget(args);
      }
    }));
    assert.equal(report.aborted, true);
    assert.equal(report.reason, 'injected_append_failure');
    assert.ok(report.transaction);
    assert.equal(report.transaction.committed, false);
    assert.equal(report.transaction.rolled_back, true, JSON.stringify(report.transaction));
    assert.deepEqual(report.transaction.rollback_errors, []);
    assert.equal(fs.readFileSync(sessionPath, 'utf8'), baselineSession);
    assert.equal(snapshotFileHashes([sessionPath], env.dataDir)[sessionPath], baselineHash);
    assert.equal(fs.existsSync(usagePath), false);
    assert.equal(readLines(sessionPath).length, 1);
    assert.equal(report.protected_files_unchanged, true);
    assert.equal(fs.existsSync(path.join(env.dataDir, BACKFILL_LOCK_FILE)), false);
  } finally {
    env.cleanup();
  }
});

test('W09 backfill append transaction: rollback removes newly created targets when they did not exist at baseline', async () => {
  const env = makeIsolatedEnv('tt-oai-w09-backfill-rollback-new-');
  try {
    let calls = 0;
    const report = await runProvenanceBackfill(backfillOptions(env, {
      appendTargetImpl: (args) => {
        calls += 1;
        if (calls === 2) throw new Error('injected_append_failure_new_file');
        return appendVerifiedTarget(args);
      }
    }));
    assert.equal(report.aborted, true);
    assert.equal(report.reason, 'injected_append_failure_new_file');
    assert.equal(report.transaction.rolled_back, true, JSON.stringify(report.transaction));
    for (const name of PROVENANCE_TARGET_FILES) {
      assert.equal(fs.existsSync(path.join(env.dataDir, name)), false, name);
    }
    assert.equal(report.protected_files_unchanged, true);
  } finally {
    env.cleanup();
  }
});

test('W09 backfill file identity protection: replacing a target inode before commit aborts the transaction', () => {
  const env = makeIsolatedEnv('tt-oai-w09-backfill-identity-');
  try {
    const sessionPath = path.join(env.dataDir, 'session-provenance.jsonl');
    const baselineLine = '{"baseline":"identity"}\n';
    fs.writeFileSync(sessionPath, baselineLine, 'utf8');
    const baselineByName = {};
    for (const name of PROVENANCE_TARGET_FILES) {
      baselineByName[name] = readVerifiedTarget(path.join(env.dataDir, name));
    }
    // Replace the path with a new inode carrying identical bytes.
    const replacementPath = path.join(env.dataDir, 'session-provenance.jsonl.replacement');
    fs.writeFileSync(replacementPath, baselineLine, 'utf8');
    fs.renameSync(replacementPath, sessionPath);
    const stagedLinesByName = {
      'session-provenance.jsonl': ['{"baseline":"identity"}', '{"new":"row"}'],
      'codex-provenance-usage.jsonl': [],
      'provider-profile-snapshots.jsonl': []
    };
    assert.throws(() => commitStagedProvenanceDelta({
      liveDir: env.dataDir,
      stagedLinesByName,
      baselineByName,
      protectedFiles: env.protectedFiles,
      protectedBefore: snapshotFileHashes(env.protectedFiles, env.dataDir),
      lockOptions: { timeoutMs: 500, staleMs: 5000 }
    }), /target_identity_changed:session-provenance\.jsonl/);
    assert.equal(fs.readFileSync(sessionPath, 'utf8'), baselineLine);
    assert.equal(fs.existsSync(path.join(env.dataDir, BACKFILL_LOCK_FILE)), false);
    for (const name of PROVENANCE_TARGET_FILES) {
      assert.equal(fs.existsSync(path.join(env.dataDir, `${name}.lock`)), false);
    }
  } finally {
    env.cleanup();
  }
});

test('W09 backfill conflict abort: immutable conflict aborts before commit and leaves targets and protected files identical', async () => {
  const env = makeIsolatedEnv('tt-oai-w09-backfill-conflict-');
  try {
    const first = await runProvenanceBackfill(backfillOptions(env));
    assert.equal(first.aborted, false, JSON.stringify(first));
    const provenancePath = path.join(env.dataDir, 'session-provenance.jsonl');
    const corrupted = JSON.parse(readLines(provenancePath)[0]);
    corrupted.account_alias = 'ffffffffffff';
    fs.writeFileSync(provenancePath, `${JSON.stringify(corrupted)}\n`, 'utf8');
    const before = snapshotFileHashes([...env.protectedFiles, provenancePath, path.join(env.dataDir, 'codex-provenance-usage.jsonl')], env.dataDir);
    const conflict = await runProvenanceBackfill(backfillOptions(env));
    assert.equal(conflict.aborted, true);
    assert.equal(conflict.reason, 'provenance_conflict');
    assert.equal(conflict.transaction.aborted_before_commit, true);
    assert.equal(conflict.transaction.committed, false);
    assert.equal(conflict.protected_files_unchanged, true);
    const after = snapshotFileHashes([...env.protectedFiles, provenancePath, path.join(env.dataDir, 'codex-provenance-usage.jsonl')], env.dataDir);
    assert.deepEqual(after, before);
    assert.equal(readLines(provenancePath).length, 1);
    assert.equal(fs.existsSync(path.join(env.dataDir, BACKFILL_LOCK_FILE)), false);
  } finally {
    env.cleanup();
  }
});
