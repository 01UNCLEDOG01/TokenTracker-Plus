'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { test } = require('node:test');

const { SessionProvenanceStore, buildProviderProfileEvidence, buildSessionProvenanceRecord } = require('../src/lib/official-account/provenance-store');
const { ProvenanceUsageStore } = require('../src/lib/official-account/provenance-usage');
const { readLocalLedgerFusionRows, aggregateQueueRowsToFusionRows } = require('../src/lib/official-account/fusion-input');
const { buildFusionDataContract } = require('../src/lib/official-account/data-contract');
const { FUSION_STATUS } = require('../src/lib/official-account/fusion');
const { withExclusiveLockSync } = require('../src/lib/official-account/append-only-store');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function runChildAppend(dir, record) {
  const script = `
    const { SessionProvenanceStore } = require(${JSON.stringify(path.resolve(__dirname, '../src/lib/official-account/provenance-store'))});
    const store = new SessionProvenanceStore({ dataDir: ${JSON.stringify(dir)} });
    store.appendIfAbsent(${JSON.stringify(record)});
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], { stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`child_exit_${code}`))));
  });
}

test('W07 store lock: live same-host holder is never stolen when old, dead holder is reclaimed', () => {
  const dir = tempDir('tt-oai-w07-lock-');
  try {
    const lockPath = path.join(dir, 'store.lock');
    const old = new Date(Date.now() - 24 * 60 * 60 * 1000);
    fs.writeFileSync(lockPath, JSON.stringify({
      schema_version: 'official-account-provenance-lock/v1',
      pid: process.pid,
      hostname: os.hostname(),
      nonce: 'live-holder',
      created_at: '2000-01-01T00:00:00.000Z',
    }), 'utf8');
    fs.utimesSync(lockPath, old, old);
    assert.throws(
      () => withExclusiveLockSync(lockPath, () => 'entered', { timeoutMs: 40, staleMs: 10 }),
      (error) => error && error.code === 'PROVENANCE_STORE_LOCK_TIMEOUT'
    );
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).nonce, 'live-holder');

    fs.writeFileSync(lockPath, JSON.stringify({
      schema_version: 'official-account-provenance-lock/v1',
      pid: 2147483647,
      hostname: os.hostname(),
      nonce: 'dead-holder',
      created_at: '2000-01-01T00:00:00.000Z',
    }), 'utf8');
    fs.utimesSync(lockPath, old, old);
    // Reclaim includes synchronous filesystem work under the guard. Allow
    // for loaded Windows CI while still checking the same reclaim behavior.
    const value = withExclusiveLockSync(lockPath, () => 'entered', { timeoutMs: 2000, staleMs: 10 });
    assert.equal(value, 'entered');
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    rmDir(dir);
  }
});

test('W07 store: concurrent writers, idempotent retry, conflict detection and consistent get/readAll', async () => {
  const dir = tempDir('tt-oai-w07-store-');
  try {
    const store = new SessionProvenanceStore({ dataDir: dir });
    const records = [];
    for (let i = 0; i < 6; i += 1) {
      records.push({ provenance_id: `prov-${i}`, session_id: `sess-${i}`, provenance_class: 'unknown', value: i });
    }
    await Promise.all(records.map((record) => runChildAppend(dir, record)));
    const all = store.readAll();
    assert.equal(all.size, 6);
    for (const record of records) {
      assert.deepEqual(all.get(record.provenance_id), record);
    }
    // readAll and get agree on the first record for a session id.
    assert.deepEqual(store.get('sess-3'), all.get('prov-3'));
    assert.equal(store.get('missing'), null);

    // Idempotent retry with different recorded_at is a duplicate, not conflict.
    const first = records[0];
    const retry = store.appendIfAbsent({ ...first, recorded_at: '2030-01-01T00:00:00.000Z' });
    assert.equal(retry.stored, false);
    assert.equal(retry.conflict, false);
    assert.equal(retry.reason, 'duplicate_ignored');

    // Same key with different immutable content is a conflict and never overwrites.
    const conflict = store.appendIfAbsent({ ...first, value: 999 });
    assert.equal(conflict.stored, false);
    assert.equal(conflict.conflict, true);
    assert.equal(conflict.reason, 'immutable_existing_record_conflict');
    assert.equal(store.readAll().get(first.provenance_id).value, 0);

    // get() returns the first record for a session when several segments exist.
    store.appendIfAbsent({ provenance_id: 'prov-0b', session_id: 'sess-0', provenance_class: 'first_party_openai_bound', value: 10 });
    assert.equal(store.get('sess-0').provenance_id, 'prov-0');
    assert.equal(store.readAll().get('prov-0b').provenance_class, 'first_party_openai_bound');
  } finally {
    rmDir(dir);
  }
});

test('W07 store: recovers from an interrupted trailing line without losing later records', () => {
  const dir = tempDir('tt-oai-w07-crash-');
  try {
    const store = new SessionProvenanceStore({ dataDir: dir });
    fs.writeFileSync(store.filePath, '{"provenance_id":"prov-a","session_id":"sess-a"}\n{"provenance_id":"broken', 'utf8');
    store.appendIfAbsent({ provenance_id: 'prov-b', session_id: 'sess-b', value: 2 });
    const all = store.readAll();
    assert.deepEqual([...all.keys()].sort(), ['prov-a', 'prov-b']);
    assert.equal(all.get('prov-b').value, 2);
  } finally {
    rmDir(dir);
  }
});

test('W07 provenance store never persists raw base_url credentials, query strings or secret paths', () => {
  const dir = tempDir('tt-oai-w07-secret-');
  try {
    const evidence = buildProviderProfileEvidence({
      profile: {
        name: 'OpenAI',
        base_url: 'https://user:topsecret@openrouter.ai:8443/private/tenant?api_key=sk-query-secret#frag',
        api_key: 'sk-raw-header',
        headers: { Authorization: 'Bearer raw-token' },
        requires_openai_auth: true
      },
      capturedAt: '2026-11-01T00:00:00.000Z'
    });
    assert.equal(evidence.profile && evidence.profile.base_url, undefined);
    assert.deepEqual(Object.keys(evidence.profile).sort(), [
      'endpoint_host_alias', 'endpoint_kind', 'endpoint_reason', 'has_base_url', 'requires_openai_auth'
    ]);
    const store = new SessionProvenanceStore({ dataDir: dir });
    const record = buildSessionProvenanceRecord({
      session: { session_id: 'sess-secret', timestamp: '2026-11-02T00:00:00.000Z', model_provider: 'custom', creator_account_id: '367f7b71-6a60-4c65-9e1b-ffdfeffcd8c7' },
      providerProfileEvidence: evidence,
      officialAccountAlias: 'b44e81ce3333',
      provenanceId: 'prov-secret'
    });
    store.appendIfAbsent(record);
    const disk = fs.readFileSync(store.filePath, 'utf8');
    for (const forbidden of ['topsecret', 'sk-query-secret', 'sk-raw-header', 'raw-token', 'user:topsecret', 'openrouter.ai', '/private/tenant', 'api_key', 'https://']) {
      assert.equal(disk.includes(forbidden), false, forbidden);
    }
    assert.equal(JSON.parse(disk.trim()).provenance_class, 'third_party_provider');
  } finally {
    rmDir(dir);
  }
});

test('W07 cache signature invalidates on equal-length rewrite, atomic replace and provenance updates', () => {
  const dir = tempDir('tt-oai-w07-cache-');
  try {
    const queuePath = path.join(dir, 'queue.jsonl');
    const provDir = path.join(dir, 'official-account');
    fs.mkdirSync(provDir, { recursive: true });
    const lineFor = (n) => JSON.stringify({ source: 'codex', hour_start: '2026-01-01T01:00:00.000Z', total_tokens: n });
    const initial = lineFor(100);
    assert.equal(initial.length, lineFor(900).length);
    fs.writeFileSync(queuePath, `${initial}\n`, 'utf8');

    const r1 = readLocalLedgerFusionRows(queuePath, { provenanceDir: provDir, officialAccountAlias: 'b44e81ce3333' });
    assert.deepEqual(r1.rows, [{ date: '2026-01-01', component: 'local_codex_unknown', tokens: '100' }]);

    // Equal-length in-place rewrite must change the content-based signature.
    fs.writeFileSync(queuePath, `${lineFor(900)}\n`, 'utf8');
    const r2 = readLocalLedgerFusionRows(queuePath, { provenanceDir: provDir, officialAccountAlias: 'b44e81ce3333' });
    assert.notEqual(r2.signature, r1.signature);
    assert.deepEqual(r2.rows, [{ date: '2026-01-01', component: 'local_codex_unknown', tokens: '900' }]);

    // Atomic replacement via rename must also invalidate.
    const tmpPath = path.join(dir, 'queue.tmp');
    fs.writeFileSync(tmpPath, `${lineFor(500)}\n`, 'utf8');
    fs.renameSync(tmpPath, queuePath);
    const r3 = readLocalLedgerFusionRows(queuePath, { provenanceDir: provDir, officialAccountAlias: 'b44e81ce3333' });
    assert.notEqual(r3.signature, r2.signature);
    assert.equal(r3.rows[0].tokens, '500');

    // Provenance store change invalidates without any queue change.
    const provStore = new SessionProvenanceStore({ dataDir: provDir });
    const usageStore = new ProvenanceUsageStore({ dataDir: provDir });
    const evidence = buildProviderProfileEvidence({
      profile: { name: 'OpenAI', requires_openai_auth: true },
      capturedAt: '2025-12-01T00:00:00.000Z'
    });
    const rec = buildSessionProvenanceRecord({
      session: { session_id: 'sess-1', timestamp: '2026-01-01T00:00:00.000Z', model_provider: 'openai', creator_account_id: '367f7b71-6a60-4c65-9e1b-ffdfeffcd8c7' },
      providerProfileEvidence: evidence,
      officialAccountAlias: 'b44e81ce3333',
      provenanceId: 'prov-1'
    });
    assert.equal(rec.provenance_class, 'first_party_openai_bound');
    provStore.appendIfAbsent(rec);
    usageStore.appendEvents([{ event_key: 'e1', provenance_id: 'prov-1', date_utc: '2026-01-01', total_tokens: '30', model: 'gpt-6' }]);
    const r4 = readLocalLedgerFusionRows(queuePath, { provenanceStore: provStore, usageStore, officialAccountAlias: 'b44e81ce3333' });
    assert.notEqual(r4.signature, r3.signature);
    assert.deepEqual(r4.rows, [
      { date: '2026-01-01', component: 'local_codex_first_party_bound', tokens: '30' },
      { date: '2026-01-01', component: 'local_codex_unknown', tokens: '470' }
    ]);
    usageStore.appendEvents([{ event_key: 'e2', provenance_id: 'prov-1', date_utc: '2026-01-01', total_tokens: '20', model: 'gpt-6' }]);
    const r5 = readLocalLedgerFusionRows(queuePath, { provenanceStore: provStore, usageStore, officialAccountAlias: 'b44e81ce3333' });
    assert.notEqual(r5.signature, r4.signature);
    assert.deepEqual(r5.rows, [
      { date: '2026-01-01', component: 'local_codex_first_party_bound', tokens: '50' },
      { date: '2026-01-01', component: 'local_codex_unknown', tokens: '450' }
    ]);
  } finally {
    rmDir(dir);
  }
});

test('W07 fusion-input ignores self-reported attribution even when all rows claim it', () => {
  const rows = [
    { source: 'codex', hour_start: '2026-01-01T01:00:00.000Z', total_tokens: 100, provenance_class: 'first_party_openai_bound', component: 'local_codex_first_party_bound', endpoint_kind: 'official_default' }
  ];
  assert.deepEqual(aggregateQueueRowsToFusionRows(rows), [
    { date: '2026-01-01', component: 'local_codex_unknown', tokens: '100' }
  ]);
});

test('W07 data contract reports the actual evaluated period for non-lifetime exact fusion', () => {
  const fusion = {
    status: FUSION_STATUS.EXACT,
    official_included: true,
    exact_total_tokens: '100',
    lower_bound_tokens: '100',
    upper_bound_tokens: '100'
  };
  const todayExact = buildFusionDataContract(fusion, { evaluatedPeriod: 'today' });
  assert.equal(todayExact.evaluated_period, 'today');
  assert.equal(todayExact.views.today.basis, 'fused_exact');
  assert.equal(todayExact.views.today.reason, 'fusion_exact_for_evaluated_period');
  assert.equal(todayExact.views.last_7_days.basis, 'local_ledger_with_separate_fusion_exact');
  assert.equal(todayExact.views.last_7_days.reason, 'fusion_exact_evaluated_for_today_only');
  assert.equal(todayExact.views.lifetime.reason, 'fusion_exact_evaluated_for_today_only');
  assert.equal(todayExact.views.trend.basis, 'local_ledger');
  assert.equal(todayExact.views.model_breakdown.official_included_in_view, false);

  const sevenDayExact = buildFusionDataContract(fusion, { evaluatedPeriod: '7d' });
  assert.equal(sevenDayExact.evaluated_period, '7d');
  assert.equal(sevenDayExact.views.last_7_days.basis, 'fused_exact');
  assert.equal(sevenDayExact.views.today.reason, 'fusion_exact_evaluated_for_7d_only');
  assert.equal(sevenDayExact.views.lifetime.reason, 'fusion_exact_evaluated_for_7d_only');
});