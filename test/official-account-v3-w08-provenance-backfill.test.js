'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { accountAliasFor } = require('../src/lib/official-account/provenance');
const {
  runProvenanceBackfill,
  snapshotFileHashes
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

function writeRollout(codexHome) {
  const dir = path.join(codexHome, 'sessions', '2026', '12', '05');
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `rollout-2026-12-05T00-00-00-${SESSION_ID}.jsonl`);
  const meta = JSON.stringify({
    type: 'session_meta',
    timestamp: '2026-12-05T00:00:00.000Z',
    payload: {
      timestamp: '2026-12-05T00:00:00.000Z',
      id: SESSION_ID,
      session_id: SESSION_ID,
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

function readLines(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean);
}

test('W08 provenance backfill is isolated in dry-run, appends only provenance files, and fails closed on conflict', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-oai-w08-backfill-test-'));
  try {
    const codexHome = path.join(root, 'codex');
    fs.mkdirSync(codexHome, { recursive: true });
    const rolloutPath = writeRollout(codexHome);
    const dataDir = path.join(root, 'tracker', 'official-account');
    fs.mkdirSync(dataDir, { recursive: true });
    const queuePath = path.join(root, 'tracker', 'queue.jsonl');
    const cursorsPath = path.join(root, 'tracker', 'cursors.json');
    const statePath = path.join(dataDir, 'state.json');
    fs.writeFileSync(queuePath, '{"rows":[]}\n');
    fs.writeFileSync(cursorsPath, '{"version":1}\n');
    fs.writeFileSync(statePath, '{"last_sync":"2026-12-05T00:00:00.000Z"}\n');
    const protectedFiles = [queuePath, cursorsPath];

    const dry = await runProvenanceBackfill({
      dataDir,
      rolloutFiles: [rolloutPath],
      codexHome,
      officialAccountAlias: OWN_ALIAS,
      apply: false,
      protectedFiles,
      now: () => new Date('2026-12-06T00:00:00.000Z')
    });
    assert.equal(dry.aborted, false);
    assert.equal(dry.reason, null);
    assert.equal(dry.flush.records.stored, 1);
    assert.equal(dry.flush.usage_events.stored, 1);
    assert.equal(dry.appended['session-provenance.jsonl'], 1);
    assert.equal(dry.appended['codex-provenance-usage.jsonl'], 1);
    assert.equal(dry.protected_files_unchanged, true);
    assert.equal(fs.existsSync(path.join(dataDir, 'session-provenance.jsonl')), false);
    assert.equal(fs.existsSync(path.join(dataDir, 'codex-provenance-usage.jsonl')), false);
    assert.equal(fs.readFileSync(statePath, 'utf8'), '{"last_sync":"2026-12-05T00:00:00.000Z"}\n');

    const apply = await runProvenanceBackfill({
      dataDir,
      rolloutFiles: [rolloutPath],
      codexHome,
      officialAccountAlias: OWN_ALIAS,
      apply: true,
      protectedFiles,
      now: () => new Date('2026-12-06T00:00:00.000Z')
    });
    assert.equal(apply.aborted, false);
    assert.equal(apply.appended['session-provenance.jsonl'], 1);
    assert.equal(apply.appended['codex-provenance-usage.jsonl'], 1);
    assert.equal(apply.appended['provider-profile-snapshots.jsonl'], 0);
    assert.equal(apply.protected_files_unchanged, true);
    assert.equal(readLines(path.join(dataDir, 'session-provenance.jsonl')).length, 1);
    assert.equal(readLines(path.join(dataDir, 'codex-provenance-usage.jsonl')).length, 1);
    assert.equal(fs.readFileSync(queuePath, 'utf8'), '{"rows":[]}\n');
    assert.equal(fs.readFileSync(cursorsPath, 'utf8'), '{"version":1}\n');
    assert.equal(fs.readFileSync(statePath, 'utf8'), '{"last_sync":"2026-12-05T00:00:00.000Z"}\n');

    const idempotent = await runProvenanceBackfill({
      dataDir,
      rolloutFiles: [rolloutPath],
      codexHome,
      officialAccountAlias: OWN_ALIAS,
      apply: true,
      protectedFiles,
      now: () => new Date('2026-12-06T00:00:00.000Z')
    });
    assert.equal(idempotent.aborted, false);
    assert.equal(idempotent.flush.records.duplicates, 1);
    assert.equal(idempotent.appended['session-provenance.jsonl'], 0);

    // Corrupt one immutable field in the isolated live copy, then replay: the
    // helper must abort before touching the live copy or protected files.
    const provenancePath = path.join(dataDir, 'session-provenance.jsonl');
    const originalLine = readLines(provenancePath)[0];
    const corrupted = JSON.parse(originalLine);
    corrupted.account_alias = 'ffffffffffff';
    fs.writeFileSync(provenancePath, `${JSON.stringify(corrupted)}\n`, 'utf8');
    const beforeHashes = snapshotFileHashes([...protectedFiles, provenancePath, statePath], dataDir);
    const conflict = await runProvenanceBackfill({
      dataDir,
      rolloutFiles: [rolloutPath],
      codexHome,
      officialAccountAlias: OWN_ALIAS,
      apply: true,
      protectedFiles,
      now: () => new Date('2026-12-06T00:00:00.000Z')
    });
    assert.equal(conflict.aborted, true);
    assert.equal(conflict.reason, 'provenance_conflict');
    assert.equal(conflict.flush.records.conflicts, 1);
    assert.equal(conflict.flush.records.stored, 0);
    assert.equal(conflict.protected_files_unchanged, true);
    const afterHashes = snapshotFileHashes([...protectedFiles, provenancePath, statePath], dataDir);
    assert.deepEqual(afterHashes, beforeHashes);
    assert.equal(readLines(provenancePath).length, 1);
    assert.equal(readLines(provenancePath)[0], `${JSON.stringify(corrupted)}`);
    assert.equal(fs.readFileSync(queuePath, 'utf8'), '{"rows":[]}\n');
    assert.equal(fs.readFileSync(cursorsPath, 'utf8'), '{"version":1}\n');
    assert.equal(fs.readFileSync(statePath, 'utf8'), '{"last_sync":"2026-12-05T00:00:00.000Z"}\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});