'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { OfficialAccountLedger } = require('../src/lib/official-account/ledger');
const { OfficialAccountAdapter } = require('../src/lib/official-account/adapter');
const {
  extractIdentity,
  extractUsage
} = require('../src/lib/official-account/whitelist');
const {
  makeTempDir,
  rmTempDir,
  syntheticAccountRead,
  syntheticUsage,
  ledgerInput,
  createFakeSpawn
} = require('./helpers/official-account-fixtures');

function append(ledger, overrides = {}) {
  const input = ledgerInput(overrides);
  return ledger.appendSnapshot(input);
}

function scopeOf(options = {}) {
  return extractIdentity(syntheticAccountRead(options)).workspaceScopeKey;
}

function listSnapshotFiles(dir, scopeKey) {
  const d = path.join(dir, 'snapshots', scopeKey);
  try { return fs.readdirSync(d).filter((n) => n.endsWith('.json')).sort(); } catch (_) { return []; }
}

test('ledger creates immutable snapshots, deduplicates multi-device repeats and keeps a separate head', () => {
  const dir = makeTempDir();
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const first = append(ledger, { capturedAt: '2026-01-02T00:00:00.000Z', receivedAt: '2026-01-02T00:00:10.000Z' });
    const scope = first.workspaceScopeKey;
    assert.ok(scope, 'verified local installation scope exists');
    assert.equal(first.status, 'current');
    assert.equal(first.headChanged, true);
    const filesAfterFirst = listSnapshotFiles(dir, scope);
    assert.equal(filesAfterFirst.length, 1);

    // Second device captured the same official content; should not create a duplicate row or double count.
    const duplicate = append(ledger, { capturedAt: '2026-01-02T00:05:00.000Z', receivedAt: '2026-01-02T00:05:10.000Z' });
    assert.equal(duplicate.status, 'duplicate');
    assert.equal(duplicate.headChanged, false);
    assert.equal(duplicate.snapshotId, first.snapshotId);
    assert.deepEqual(listSnapshotFiles(dir, scope), filesAfterFirst);
    const view = ledger.getCurrentView(scope, { now: new Date('2026-01-02T01:00:00Z') });
    assert.equal(view.snapshot.summary.lifetimeTokens, '3500');
    assert.equal(view.head.revision_count, 1);
    assert.equal(ledger.getRetainedDates(scope).length, 2);
  } finally {
    rmTempDir(dir);
  }
});

test('history upward revision applies immediately while retaining old snapshots and exact integer strings', () => {
  const dir = makeTempDir();
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const first = append(ledger, { capturedAt: '2026-01-02T00:00:00.000Z', receivedAt: '2026-01-02T00:00:10.000Z' });
    const scope = first.workspaceScopeKey;
    const up = append(ledger, {
      usageOptions: { dates: [['2026-01-01', 1000], ['2026-01-02', 4000]] },
      capturedAt: '2026-01-03T00:00:00.000Z',
      receivedAt: '2026-01-03T00:00:10.000Z'
    });
    assert.equal(up.status, 'current');
    assert.equal(up.revisionKind, 'upward_or_extended');
    assert.equal(up.headChanged, true);
    const view = ledger.getCurrentView(scope, { now: new Date('2026-01-03T01:00:00Z') });
    assert.equal(view.snapshot.summary.lifetimeTokens, '5000');
    assert.equal(view.snapshot.summary.peakDailyTokens, '4000');
    assert.equal(view.snapshot.summary.lifetimeTokens, '5000');
    assert.equal(listSnapshotFiles(dir, scope).length, 2);
    assert.equal(ledger.getRetainedDates(scope).join(','), '2026-01-01,2026-01-02');
    const log = ledger.readRevisionLog(scope);
    assert.equal(log.some((e) => e.event === 'revision_applied'), true);
  } finally {
    rmTempDir(dir);
  }
});

test('downward revision requires corroboration and never uses MAX to hide the revised value', () => {
  const dir = makeTempDir();
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const seed = append(ledger, { capturedAt: '2026-01-02T00:00:00.000Z', receivedAt: '2026-01-02T00:00:10.000Z' });
    const scope = seed.workspaceScopeKey;

    const downwardUsage = { dates: [['2026-01-01', 900], ['2026-01-02', 2500]] };
    const first = append(ledger, {
      usageOptions: downwardUsage,
      capturedAt: '2026-01-03T00:00:00.000Z',
      receivedAt: '2026-01-03T00:00:10.000Z'
    });
    assert.equal(first.status, 'pending_confirmation');
    assert.equal(first.revisionKind, 'downward_revision');
    assert.equal(first.headChanged, false);
    let view = ledger.getCurrentView(scope, { now: new Date('2026-01-03T01:00:00Z') });
    assert.equal(view.snapshot.summary.lifetimeTokens, '3500', 'old head remains current while pending');
    assert.equal(view.pendingRevision.snapshot_id, first.snapshotId);

    // Second identical later observation confirms the downward revision.
    const second = append(ledger, {
      usageOptions: downwardUsage,
      capturedAt: '2026-01-04T00:00:00.000Z',
      receivedAt: '2026-01-04T00:00:10.000Z'
    });
    assert.equal(second.status, 'revision_confirmed');
    assert.equal(second.revisionKind, 'downward_revision');
    assert.equal(second.headChanged, true);
    view = ledger.getCurrentView(scope, { now: new Date('2026-01-04T01:00:00Z') });
    assert.equal(view.snapshot.summary.lifetimeTokens, '3400');
    assert.equal(view.snapshot.summary.peakDailyTokens, '2500');
    assert.equal(view.snapshot.daily_buckets[0].tokens, '900');
    assert.equal(view.pendingRevision, null);
    assert.equal(view.head.ordering_certainty, 'server_order_unknown_confirmed_by_repeated_observation');
    assert.equal(listSnapshotFiles(dir, scope).length, 2, 'old and revised snapshots both retained');
    assert.equal(ledger.getRetainedDates(scope).join(','), '2026-01-01,2026-01-02');
    const log = ledger.readRevisionLog(scope);
    assert.equal(log.some((e) => e.event === 'revision_pending_confirmation'), true);
    assert.equal(log.some((e) => e.event === 'revision_confirmed_after_corroboration'), true);
  } finally {
    rmTempDir(dir);
  }
});

test('history window shrink is pending until corroborated, retains removed dates and flags window uncertainty', () => {
  const dir = makeTempDir();
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const seed = append(ledger, {
      usageOptions: {
        dates: [['2026-01-01', 100], ['2026-01-02', 200], ['2026-01-03', 300]]
      },
      capturedAt: '2026-01-04T00:00:00.000Z',
      receivedAt: '2026-01-04T00:00:10.000Z'
    });
    const scope = seed.workspaceScopeKey;
    const shrunk = { dates: [['2026-01-02', 200], ['2026-01-03', 300]] };
    const first = append(ledger, {
      usageOptions: shrunk,
      capturedAt: '2026-01-05T00:00:00.000Z',
      receivedAt: '2026-01-05T00:00:10.000Z'
    });
    assert.equal(first.status, 'pending_confirmation');
    assert.equal(first.revisionKind, 'downward_or_window_shrink');
    const second = append(ledger, {
      usageOptions: shrunk,
      capturedAt: '2026-01-06T00:00:00.000Z',
      receivedAt: '2026-01-06T00:00:10.000Z'
    });
    assert.equal(second.status, 'revision_confirmed');
    assert.equal(second.headChanged, true);
    const view = ledger.getCurrentView(scope, { now: new Date('2026-01-06T01:00:00Z') });
    assert.equal(view.snapshot.coverage.windowStart, '2026-01-02');
    assert.equal(view.snapshot.coverage.historyWindowGuaranteed, false);
    assert.deepEqual(ledger.getRetainedDates(scope), ['2026-01-01', '2026-01-02', '2026-01-03']);
    assert.equal(listSnapshotFiles(dir, scope).length, 2);
  } finally {
    rmTempDir(dir);
  }
});

test('missing days inside an observed window are counted and never converted to zero buckets', () => {
  const dir = makeTempDir();
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const result = append(ledger, {
      usageOptions: { dates: [['2026-01-01', 100], ['2026-01-03', 300]] }
    });
    const scope = result.workspaceScopeKey;
    assert.equal(result.status, 'current');
    const view = ledger.getCurrentView(scope, { now: new Date('2026-01-02T01:00:00Z') });
    assert.equal(view.snapshot.coverage.missingDaysWithinWindow, 1);
    assert.equal(view.snapshot.coverage.bucketCount, 2);
    assert.equal(view.snapshot.daily_buckets.some((b) => b.date === '2026-01-02'), false);
    assert.equal(view.snapshot.daily_buckets.length, 2);
  } finally {
    rmTempDir(dir);
  }
});

test('old snapshot replay, client clock skew and same-capture-time conflict never overwrite a newer head', () => {
  const dir = makeTempDir();
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const first = append(ledger, { capturedAt: '2026-01-02T00:00:00.000Z', receivedAt: '2026-01-02T00:00:10.000Z' });
    const scope = first.workspaceScopeKey;
    const current = append(ledger, {
      usageOptions: { dates: [['2026-01-01', 1000], ['2026-01-02', 3500]] },
      capturedAt: '2026-01-03T00:00:00.000Z',
      receivedAt: '2026-01-03T00:00:10.000Z'
    });
    assert.equal(current.status, 'current');
    const headId = current.snapshotId;

    // Exact replay of the older snapshot content
    const replay = append(ledger, { capturedAt: '2026-01-04T00:00:00.000Z', receivedAt: '2026-01-04T00:00:10.000Z' });
    assert.equal(replay.status, 'old_snapshot_replay');
    assert.equal(replay.headChanged, false);

    // Candidate with client clock behind head but received later (different content)
    const skewBehind = append(ledger, {
      usageOptions: { dates: [['2026-01-01', 1000], ['2026-01-02', 9999]] },
      capturedAt: '2026-01-02T12:00:00.000Z',
      receivedAt: '2026-01-04T00:00:10.000Z'
    });
    assert.equal(skewBehind.status, 'clock_skew_or_replay');
    assert.equal(skewBehind.headChanged, false);

    // Candidate captured in the future beyond skew tolerance
    const skewAhead = append(ledger, {
      usageOptions: { dates: [['2026-01-01', 1000], ['2026-01-02', 8888]] },
      capturedAt: '2026-01-05T00:00:00.000Z',
      receivedAt: '2026-01-04T01:00:00.000Z'
    });
    assert.equal(skewAhead.status, 'clock_skew_suspect');
    assert.equal(skewAhead.headChanged, false);

    // Same captured_at as current but different content -> conflict unresolved
    const conflict = append(ledger, {
      usageOptions: { dates: [['2026-01-01', 1000], ['2026-01-02', 7777]] },
      capturedAt: '2026-01-03T00:00:00.000Z',
      receivedAt: '2026-01-03T00:05:00.000Z'
    });
    assert.equal(conflict.status, 'conflict_unresolved');
    assert.equal(conflict.headChanged, false);
    const view = ledger.getCurrentView(scope, { now: new Date('2026-01-05T00:00:00Z') });
    assert.equal(view.head.current_snapshot_id, headId);
    assert.equal(view.snapshot.summary.lifetimeTokens, '4500');
    assert.ok(view.head.unresolved_conflict);
  } finally {
    rmTempDir(dir);
  }
});

test('unverified identity is stored unassigned and never auto-merged across devices', () => {
  const dir = makeTempDir();
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const unverifiedIdentity = extractIdentity({
      account: { type: 'chatgpt', email: null, planType: 'plus' },
      requiresOpenaiAuth: true
    });
    assert.equal(unverifiedIdentity.mergeEligible, false);
    const result = ledger.appendSnapshot({
      identity: unverifiedIdentity,
      usage: extractUsage(syntheticUsage()),
      client: { kind: 'test', version: '1' },
      capturedAt: '2026-01-02T00:00:00.000Z',
      receivedAt: '2026-01-02T00:00:10.000Z'
    });
    assert.equal(result.status, 'unassigned_identity');
    assert.equal(result.workspaceScopeKey, null);
    assert.equal(ledger.listWorkspaces().length, 0);
    assert.equal(listSnapshotFiles(dir, '_unassigned').length, 1);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'heads')), []);
  } finally {
    rmTempDir(dir);
  }
});

test('different accounts/workspaces remain isolated and planType or model does not become identity', () => {
  const dir = makeTempDir();
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const idA = extractIdentity(syntheticAccountRead({ chatgptAccountId: 'acct_alpha', planType: 'plus' }));
    const idB = extractIdentity(syntheticAccountRead({ chatgptAccountId: 'acct_beta', planType: 'business' }));
    const idSamePlan = extractIdentity(syntheticAccountRead({ chatgptAccountId: 'acct_alpha', planType: 'business' }));
    assert.equal(idA.observedScopeHash, idSamePlan.observedScopeHash);
    assert.notEqual(idA.observedScopeHash, idB.observedScopeHash);
    assert.equal(idA.workspaceScopeKey, null);
    assert.notEqual(idA.workspaceAlias, idB.workspaceAlias);

    ledger.appendSnapshot({ ...ledgerInput({ identityOptions: { chatgptAccountId: 'acct_alpha', planType: 'plus' }, usageOptions: { dates: [['2026-01-01', 111]] }, capturedAt: '2026-01-02T00:00:00.000Z', receivedAt: '2026-01-02T00:00:10.000Z' }) });
    ledger.appendSnapshot({ ...ledgerInput({ identityOptions: { chatgptAccountId: 'acct_beta', planType: 'business' }, usageOptions: { dates: [['2026-01-01', 999]] }, capturedAt: '2026-01-02T00:00:00.000Z', receivedAt: '2026-01-02T00:00:10.000Z' }) });
    const views = ledger.listWorkspaces().map((h) => ledger.getCurrentView(h.workspace_scope_key, { now: new Date('2026-01-02T01:00:00Z') }));
    assert.equal(views.length, 2);
    const values = views.map((v) => v.snapshot.summary.lifetimeTokens).sort();
    assert.deepEqual(values, ['111', '999']);
    for (const v of views) {
      assert.equal(v.snapshot.identity.merge_eligible, false);
      assert.equal(v.snapshot.identity.identity_stability, 'unverified');
      assert.equal(v.snapshot.identity.workspace_scope_key, v.workspaceScopeKey);
    }
  } finally {
    rmTempDir(dir);
  }
});

test('null fields, empty response and inconsistent payloads are stored but never replace the current head', () => {
  const dir = makeTempDir();
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const first = append(ledger, { capturedAt: '2026-01-02T00:00:00.000Z', receivedAt: '2026-01-02T00:00:10.000Z' });
    const scope = first.workspaceScopeKey;

    const nullResult = append(ledger, {
      usageOptions: {
        summaryOverrides: { lifetimeTokens: null },
        bucketsState: 'observed'
      },
      capturedAt: '2026-01-03T00:00:00.000Z',
      receivedAt: '2026-01-03T00:00:10.000Z'
    });
    assert.equal(nullResult.status, 'incomplete_ignored');
    assert.equal(nullResult.headChanged, false);

    const emptyResult = append(ledger, {
      usageOptions: { summaryBase: {}, bucketsState: 'observed', dates: [] },
      capturedAt: '2026-01-04T00:00:00.000Z',
      receivedAt: '2026-01-04T00:00:10.000Z'
    });
    assert.equal(emptyResult.status, 'incomplete_ignored');

    const nullBuckets = append(ledger, {
      usageOptions: { bucketsState: 'null' },
      capturedAt: '2026-01-05T00:00:00.000Z',
      receivedAt: '2026-01-05T00:00:10.000Z'
    });
    assert.equal(nullBuckets.status, 'incomplete_ignored');

    const inconsistent = append(ledger, {
      usageOptions: { summaryOverrides: { lifetimeTokens: 999999 } },
      capturedAt: '2026-01-06T00:00:00.000Z',
      receivedAt: '2026-01-06T00:00:10.000Z'
    });
    assert.equal(inconsistent.status, 'inconsistent_ignored');

    const view = ledger.getCurrentView(scope, { now: new Date('2026-01-06T01:00:00Z') });
    assert.equal(view.snapshot.summary.lifetimeTokens, '3500');
    assert.equal(view.head.current_snapshot_id !== null, true);
    assert.equal(listSnapshotFiles(dir, scope).length, 5, 'all snapshots retained immutably');
    const storedNull = ledger.readSnapshotById(scope, nullResult.snapshotId);
    assert.equal(storedNull.summary_presence.lifetimeTokens, 'null');
    assert.equal(storedNull.summary.lifetimeTokens, null);
  } finally {
    rmTempDir(dir);
  }
});

test('cache corruption is quarantined and recovered from immutable snapshots/state without deleting evidence', () => {
  const dir = makeTempDir();
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const first = append(ledger, { capturedAt: '2026-01-02T00:00:00.000Z', receivedAt: '2026-01-02T00:00:10.000Z' });
    const scope = first.workspaceScopeKey;

    // Corrupt head
    fs.writeFileSync(ledger.headFile(scope), '{broken head', 'utf8');
    const recoveredHead = ledger.readHead(scope);
    assert.equal(recoveredHead.current_snapshot_id, first.snapshotId);
    assert.equal(recoveredHead.recovered_from_corruption, true);
    assert.equal(fs.readdirSync(ledger.quarantineDir).some((n) => n.includes('head') && n.endsWith('.corrupt')), true);

    // Corrupt state.json; sequence must rebuild from snapshots
    fs.writeFileSync(ledger.stateFile, 'not json at all', 'utf8');
    const rebuiltState = ledger.loadState();
    assert.equal(rebuiltState.sequence >= 1, true);
    assert.equal(rebuiltState.corrupt_recoveries.length >= 1, true);

    // Add second snapshot then corrupt it; view must quarantine it and next append rebuilds from older valid snapshot.
    const second = append(ledger, {
      usageOptions: { dates: [['2026-01-01', 1000], ['2026-01-02', 5000]] },
      capturedAt: '2026-01-03T00:00:00.000Z',
      receivedAt: '2026-01-03T00:00:10.000Z'
    });
    assert.equal(second.status, 'current');
    const secondFile = path.join(dir, 'snapshots', scope, `${second.snapshotId}.json`);
    fs.writeFileSync(secondFile, '{corrupt snapshot', 'utf8');
    const view = ledger.getCurrentView(scope, { now: new Date('2026-01-03T01:00:00Z') });
    // readSnapshotById quarantines corrupt file, so the view cannot display it; evidence remains in quarantine.
    assert.equal(view, null);
    assert.equal(fs.readdirSync(ledger.quarantineDir).some((n) => n.includes(second.snapshotId) && n.endsWith('.corrupt')), true);

    const third = append(ledger, {
      usageOptions: { dates: [['2026-01-01', 1000], ['2026-01-02', 6000]] },
      capturedAt: '2026-01-04T00:00:00.000Z',
      receivedAt: '2026-01-04T00:00:10.000Z'
    });
    assert.equal(third.status, 'current');
    assert.equal(third.headChanged, true);
    const repairedView = ledger.getCurrentView(scope, { now: new Date('2026-01-04T01:00:00Z') });
    assert.equal(repairedView.snapshot.summary.lifetimeTokens, '7000');
  } finally {
    rmTempDir(dir);
  }
});

test('disable, unbind and rebind control visibility and block silent re-merge', async () => {
  const dir = makeTempDir();
  try {
    const fake = createFakeSpawn();
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const adapter = new OfficialAccountAdapter({
      ledger,
      discoverBinaryImpl: () => ({ selected: { kind: 'npm-cli', version: '0.0.0-test', path: 'C:\\fake\\codex.exe' } }),
      clientFactory: () => makeClient(fake.spawnImpl),
      sleep: async () => {},
      retryOptions: { maxAttempts: 1 }
    });
    const first = await adapter.sync();
    assert.equal(first.ok, true);
    const scope = first.workspaceScopeKey;
    assert.equal(adapter.listViews().length, 1);

    adapter.disable();
    const disabledResult = await adapter.sync();
    assert.equal(disabledResult.ok, false);
    assert.equal(disabledResult.error.category, 'disabled');
    adapter.enable();

    const unbound = adapter.unbindWorkspace(scope);
    assert.equal(unbound.unbound, true);
    assert.equal(adapter.listViews().length, 0);
    assert.equal(ledger.getCurrentView(scope), null);
    assert.equal(ledger.listWorkspaces({ includeUnbound: true }).length, 1);
    assert.equal(ledger.listWorkspaces({ includeUnbound: true })[0].unbound_at !== null, true);

    const afterUnbindFake = createFakeSpawn({
      usageResponse: syntheticUsage({ dates: [['2026-01-01', 9999]] })
    });
    adapter.clientFactory = () => makeClient(afterUnbindFake.spawnImpl);
    const ignored = await adapter.sync();
    assert.equal(ignored.ok, true);
    assert.equal(ignored.status, 'unbound_ignored');
    assert.equal(ignored.headChanged, false);
    const headAfter = ledger.readHead(scope);
    assert.equal(headAfter.current_snapshot_id, first.snapshotId);
    assert.equal(headAfter.unbound_at !== null, true);

    adapter.rebindWorkspace(scope);
    assert.equal(adapter.listViews().length, 1);
  } finally {
    rmTempDir(dir);
  }
});

test('offline failure preserves last success, marks error, and recovery clears error/staleness', async () => {
  const dir = makeTempDir();
  try {
    let nowMs = Date.parse('2026-01-02T00:00:00.000Z');
    const clock = () => new Date(nowMs);
    const fakeOk = createFakeSpawn();
    const ledger = new OfficialAccountLedger({ dataDir: dir, now: clock });
    const adapter = new OfficialAccountAdapter({
      ledger,
      now: clock,
      staleThresholdMs: 60 * 60 * 1000,
      discoverBinaryImpl: () => ({ selected: { kind: 'npm-cli', version: '0.0.0-test', path: 'C:\\fake\\codex.exe' } }),
      clientFactory: () => makeClient(fakeOk.spawnImpl, { now: () => nowMs }),
      sleep: async () => {},
      retryOptions: { maxAttempts: 1 }
    });
    const ok = await adapter.sync({ capturedAt: '2026-01-02T00:00:00.000Z' });
    assert.equal(ok.ok, true);
    const scope = ok.workspaceScopeKey;
    let view = adapter.getCurrentView(scope, { now: new Date('2026-01-02T00:30:00Z') });
    assert.equal(view.stale, false);

    nowMs = Date.parse('2026-01-02T02:00:00.000Z');
    adapter.discoverBinaryImpl = () => ({ selected: null, candidates: [], found: false });
    const failed = await adapter.sync();
    assert.equal(failed.ok, false);
    assert.equal(failed.error.category, 'codex_not_found');
    view = adapter.getCurrentView(scope, { now: new Date('2026-01-02T02:00:00Z') });
    assert.equal(view.stale, true);
    assert.equal(view.lastErrorCategory, 'codex_not_found');
    assert.equal(view.snapshot.summary.lifetimeTokens, '3500', 'offline keeps last success snapshot');

    nowMs = Date.parse('2026-01-03T00:00:00.000Z');
    const fakeRecovered = createFakeSpawn({
      usageResponse: syntheticUsage({ dates: [['2026-01-01', 1000], ['2026-01-02', 2500], ['2026-01-03', 500]] })
    });
    adapter.discoverBinaryImpl = () => ({ selected: { kind: 'npm-cli', version: '0.0.0-test', path: 'C:\\fake\\codex.exe' } });
    adapter.clientFactory = () => makeClient(fakeRecovered.spawnImpl, { now: () => nowMs });
    const recovered = await adapter.sync({ capturedAt: '2026-01-03T00:00:00.000Z' });
    assert.equal(recovered.ok, true);
    view = adapter.getCurrentView(scope, { now: new Date('2026-01-03T00:00:05Z') });
    assert.equal(view.stale, false);
    assert.equal(view.lastErrorCategory, null);
    assert.equal(view.snapshot.summary.lifetimeTokens, '4000');
  } finally {
    rmTempDir(dir);
  }
});

test('long-term cumulative growth with large integers remains exact across many snapshots', () => {
  const dir = makeTempDir();
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const identity = extractIdentity(syntheticAccountRead({ chatgptAccountId: 'acct_synthetic_growth' }));
    const base = 900719925474000n;
    const buckets = [];
    let lastResult;
    for (let i = 0; i < 40; i += 1) {
      const dayDate = new Date(Date.UTC(2026, 1, 1 + i));
      const day = dayDate.toISOString().slice(0, 10);
      buckets.push({ startDate: day, tokens: base });
      const lifetime = base * BigInt(i + 1);
      const captured = new Date(Date.UTC(2026, 1, 1, 0, i, 0)).toISOString();
      const received = new Date(Date.UTC(2026, 1, 1, 0, i, 10)).toISOString();
      const usage = extractUsage({
        summary: {
          lifetimeTokens: lifetime,
          peakDailyTokens: base,
          longestRunningTurnSec: 3600n,
          currentStreakDays: BigInt(i + 1),
          longestStreakDays: BigInt(i + 1)
        },
        dailyUsageBuckets: buckets.map((b) => ({ startDate: b.startDate, tokens: b.tokens }))
      });
      lastResult = ledger.appendSnapshot({
        identity,
        usage,
        client: { kind: 'test', version: '1' },
        capturedAt: captured,
        receivedAt: received
      });
      assert.equal(lastResult.status, 'current', `snapshot ${i} should apply upward`);
    }
    const expected = (base * 40n).toString();
    assert.equal(lastResult.status, 'current');
    const scope = lastResult.workspaceScopeKey;
    assert.ok(scope);
    assert.equal(listSnapshotFiles(dir, scope).length, 40);
    const view = ledger.getCurrentView(scope, { now: new Date('2026-03-20T00:00:00Z') });
    assert.equal(view.snapshot.summary.lifetimeTokens, expected);
    assert.equal(view.snapshot.summary.peakDailyTokens, base.toString());
    assert.equal(view.head.revision_count, 40);
    assert.equal(listSnapshotFiles(dir, scope).length, 40);
    const rawSnapshot = fs.readFileSync(path.join(dir, 'snapshots', scope, `${view.snapshot.snapshot_id}.json`), 'utf8');
    assert.equal(rawSnapshot.includes(expected), true);
  } finally {
    rmTempDir(dir);
  }
});

function makeClient(spawnImpl, extra = {}) {
  const { AppServerClient } = require('../src/lib/official-account/app-server-client');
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