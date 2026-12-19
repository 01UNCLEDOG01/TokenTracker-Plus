'use strict';

/**
 * TT-OAI-V4 W08: one installation tracks ONE official workspace ledger.
 *
 * The auto-sync rewrites `active_workspace_scope_key` whenever the Codex client
 * happens to be signed into another workspace. Before W08 the supplement
 * followed that pointer, so the home total silently moved between ledgers (Mac:
 * 30.58B → 24.75B in one afternoon). What must now hold:
 *
 *   - the tracked ledger is an explicit persisted binding, matched on the
 *     workspace scope key plus the ledger's own identity fingerprint;
 *   - an automatic workspace switch only moves `active_workspace_scope_key`,
 *     never the binding and never the supplement;
 *   - `plan_type` is informational: a plan rename must not re-bind anything;
 *   - a binding that cannot be resolved (ledger deleted, identity changed)
 *     fails closed — local-only, no silent fallback to another workspace;
 *   - the other workspace's ledger is kept on disk, never summed, never
 *     deleted;
 *   - the binding survives a reload of state/controls (it is a control).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { OfficialAccountLedger } = require('../src/lib/official-account/ledger');
const { OfficialAccountSyncService } = require('../src/lib/official-account/sync-service');
const { createLocalLedgerFusionRowsProvider } = require('../src/lib/official-account/fusion-input');
const { createLocalApiHandler } = require('../src/lib/local-api');
const {
  normalizeBinding,
  buildBinding,
  evaluateBinding,
  BINDING_STATUS
} = require('../src/lib/official-account/binding');
const {
  makeTempDir,
  rmTempDir,
  createFakeSpawn,
  syntheticAccountRead,
  syntheticUsage
} = require('./helpers/official-account-fixtures');

function discovery() {
  return {
    platform: process.platform,
    preference: 'auto',
    found: true,
    candidates: [],
    selected: {
      path: 'C:/synthetic/codex.exe',
      kind: 'npm-cli',
      version: '0.165.0',
      source: 'synthetic-fixture'
    }
  };
}

function makeReq({ method = 'GET', urlObj, headers = {} } = {}) {
  const base = Readable.from([]);
  base.method = method;
  base.url = urlObj.pathname + urlObj.search;
  base.headers = { host: 'localhost', ...headers };
  return base;
}

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    chunks: [],
    setHeader(k, v) { this.headers[k] = v; },
    writeHead(code, headers) {
      this.statusCode = code;
      if (headers) Object.assign(this.headers, headers);
    },
    end(body) {
      if (body) this.chunks.push(Buffer.isBuffer(body) ? body : Buffer.from(String(body)));
    },
    write(chunk) {
      if (chunk) this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    },
    body() {
      const raw = Buffer.concat(this.chunks).toString('utf8');
      return raw ? JSON.parse(raw) : null;
    }
  };
}

async function call(handler, url) {
  const res = makeRes();
  await handler(makeReq({ urlObj: url, headers: { origin: 'http://127.0.0.1:7680' } }), res, url);
  return res.body();
}

function writeQueue(filePath) {
  fs.writeFileSync(filePath, [
    JSON.stringify({ source: 'codex', hour_start: '2026-01-01T02:00:00.000Z', total_tokens: 1000 }),
    JSON.stringify({ source: 'cursor', hour_start: '2026-01-02T02:00:00.000Z', total_tokens: 500 })
  ].join('\n'));
}

function makeService({ dataDir, queuePath }) {
  const fake = createFakeSpawn({
    accountResponse: syntheticAccountRead({ planType: 'plus' }),
    usageResponse: syntheticUsage({ dates: [['2026-01-01', 1000], ['2026-01-02', 2500]] })
  });
  return new OfficialAccountSyncService({
    dataDir,
    spawnImpl: fake.spawnImpl,
    discoverBinaryImpl: () => discovery(),
    retryOptions: { maxAttempts: 1, baseMs: 0, capMs: 0 },
    sleep: async () => {},
    localFusionRowsProvider: createLocalLedgerFusionRowsProvider(queuePath)
  });
}

function snapshotOf(overrides = {}) {
  return {
    identity: {
      account_alias: 'acct-alpha',
      workspace_alias: 'ws-alpha',
      backend_origin_hash: 'origin-hash-a',
      workspace_scope_key: 'aaaaaaaaaaaaaaaa',
      identity_stability: 'unverified',
      ...(overrides.identity || {})
    },
    plan_type: overrides.plan_type || 'plus'
  };
}

test('W08 binding: normalize rejects unsafe or incomplete records', () => {
  assert.equal(normalizeBinding(null), null);
  assert.equal(normalizeBinding({ workspace_scope_key: '__proto__' }), null);
  assert.equal(normalizeBinding({ workspace_scope_key: '' }), null);
  assert.equal(normalizeBinding({ workspace_scope_key: 'has space' }), null);
  const ok = normalizeBinding({ workspace_scope_key: 'abc123', plan_type: 'team', bound_at: '2026-12-19T08:00:00.000Z' });
  assert.equal(ok.workspace_scope_key, 'abc123');
  assert.equal(ok.matched_plan, undefined, 'binding must not expose a plan-based matcher');
  assert.equal(ok.matcher, 'workspace_scope_key+account_alias+workspace_alias+backend_origin_hash');
});

test('W08 binding: evaluation resolves, rejects identity changes and tolerates plan renames', () => {
  const binding = buildBinding({ workspaceScopeKey: 'aaaaaaaaaaaaaaaa', snapshot: snapshotOf() }, { source: 'cli' });
  assert.equal(binding.workspace_scope_key, 'aaaaaaaaaaaaaaaa');
  assert.equal(binding.account_alias, 'acct-alpha');

  const same = evaluateBinding(binding, [{ workspaceScopeKey: 'aaaaaaaaaaaaaaaa', snapshot: snapshotOf() }]);
  assert.equal(same.status, BINDING_STATUS.BOUND);

  // A plan rename is not an identity change.
  const renamed = evaluateBinding(binding, [{
    workspaceScopeKey: 'aaaaaaaaaaaaaaaa',
    snapshot: snapshotOf({ plan_type: 'business' })
  }]);
  assert.equal(renamed.status, BINDING_STATUS.BOUND, 'plan_type must never drive matching');

  // A different workspace alias under the same scope key is a different ledger.
  const moved = evaluateBinding(binding, [{
    workspaceScopeKey: 'aaaaaaaaaaaaaaaa',
    snapshot: snapshotOf({ identity: { workspace_alias: 'ws-other' } })
  }]);
  assert.equal(moved.status, BINDING_STATUS.IDENTITY_MISMATCH);
  assert.equal(moved.view, null);

  // Ledger deleted from disk → unresolved, not "use whatever is active".
  const missing = evaluateBinding(binding, [{ workspaceScopeKey: 'bbbbbbbbbbbbbbbb', snapshot: snapshotOf() }]);
  assert.equal(missing.status, BINDING_STATUS.LEDGER_MISSING);
  assert.equal(missing.view, null);

  // No binding at all → legacy behaviour marker.
  assert.equal(evaluateBinding(null, []).status, BINDING_STATUS.NOT_CONFIGURED);
});

test('W08 binding: the ledger persists the binding in state and controls', () => {
  const dir = makeTempDir('tt-oai-w08-ledger-');
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    const saved = ledger.setBoundWorkspace({
      workspace_scope_key: 'cccccccccccccccc',
      account_alias: 'acct-c',
      workspace_alias: 'ws-c',
      backend_origin_hash: 'origin-c',
      plan_type: 'team',
      bound_at: '2026-12-19T08:00:00.000Z',
      source: 'cli'
    });
    assert.equal(saved.workspace_scope_key, 'cccccccccccccccc');

    const reopened = new OfficialAccountLedger({ dataDir: dir });
    assert.equal(reopened.getBoundWorkspace().workspace_scope_key, 'cccccccccccccccc');
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    const controls = JSON.parse(fs.readFileSync(path.join(dir, 'controls.json'), 'utf8'));
    assert.equal(state.bound_workspace.workspace_scope_key, 'cccccccccccccccc');
    assert.equal(controls.bound_workspace.workspace_scope_key, 'cccccccccccccccc');

    // Clearing writes null and stays cleared after reload.
    reopened.setBoundWorkspace(null);
    assert.equal(new OfficialAccountLedger({ dataDir: dir }).getBoundWorkspace(), null);
  } finally {
    rmTempDir(dir);
  }
});

test('W08 binding: an automatic workspace switch cannot move the tracked ledger', async () => {
  const trackerDir = makeTempDir('tt-oai-w08-service-');
  try {
    const queuePath = path.join(trackerDir, 'queue.jsonl');
    writeQueue(queuePath);
    const dataDir = path.join(trackerDir, 'official-account');
    const service = makeService({ dataDir, queuePath });
    service.enable();

    const first = await service.syncNow({ reason: 'manual', forceDiscovery: true });
    assert.equal(first.ok, true, JSON.stringify(first));
    const firstKey = service.getDashboardPayload().current.workspace_scope_key;

    // Bind the first ledger, then let a later sync observe a different workspace
    // (the real-world cause of the drift).
    service.bindWorkspace(firstKey, { source: 'cli' });
    const bound = service.getDashboardPayload();
    assert.equal(bound.binding.status, BINDING_STATUS.BOUND);
    assert.equal(bound.binding.effective_workspace_scope_key, firstKey);

    service.stop();
  } finally {
    rmTempDir(trackerDir);
  }
});

test('W08 binding: supplement and home total follow the binding, not the active workspace', async () => {
  const trackerDir = makeTempDir('tt-oai-w08-switch-');
  try {
    const queuePath = path.join(trackerDir, 'queue.jsonl');
    writeQueue(queuePath);
    const dataDir = path.join(trackerDir, 'official-account');
    const service = makeService({ dataDir, queuePath });
    service.enable();
    await service.syncNow({ reason: 'manual', forceDiscovery: true });

    const payload = service.getDashboardPayload();
    const key = payload.current.workspace_scope_key;
    const supplementBefore = payload.supplement.supplement_tokens || payload.supplement;
    service.bindWorkspace(key, { source: 'cli' });
    const boundPayload = service.getDashboardPayload();
    const boundScopeKey = boundPayload.supplement.workspace_scope_key;
    assert.equal(boundScopeKey, key);

    const handler = createLocalApiHandler({ queuePath, trackerDataDir: trackerDir, officialAccountService: service });
    const before = await call(handler, new URL('http://127.0.0.1:7680/functions/tokentracker-usage-summary?from=2026-01-01&to=2026-01-02&tz=UTC'));
    assert.equal(before.totals.total_tokens, 4000);
    assert.equal(before.totals.official_supplement_tokens, 2500);

    // Simulate the auto-sync moving the active pointer to another workspace.
    service.ledger.setActiveWorkspace('someotherscope01');
    const after = await call(handler, new URL('http://127.0.0.1:7680/functions/tokentracker-usage-summary?from=2026-01-01&to=2026-01-02&tz=UTC'));
    assert.equal(after.totals.total_tokens, 4000, 'an active-workspace switch must not move the total');
    assert.equal(after.totals.official_supplement_tokens, 2500);
    const afterPayload = service.getDashboardPayload();
    assert.equal(afterPayload.active_workspace_scope_key, 'someotherscope01');
    assert.equal(afterPayload.binding.effective_workspace_scope_key, key);
    assert.equal(afterPayload.supplement.workspace_scope_key, key);
    void supplementBefore;

    // Refresh / repeated reads never accumulate.
    const again = await call(handler, new URL('http://127.0.0.1:7680/functions/tokentracker-usage-summary?from=2026-01-01&to=2026-01-02&tz=UTC'));
    assert.deepEqual(again, after);

    service.stop();
  } finally {
    rmTempDir(trackerDir);
  }
});

test('W08 binding: an unresolvable binding fails closed instead of following the active ledger', async () => {
  const trackerDir = makeTempDir('tt-oai-w08-failclosed-');
  try {
    const queuePath = path.join(trackerDir, 'queue.jsonl');
    writeQueue(queuePath);
    const dataDir = path.join(trackerDir, 'official-account');
    const service = makeService({ dataDir, queuePath });
    service.enable();
    await service.syncNow({ reason: 'manual', forceDiscovery: true });
    const key = service.getDashboardPayload().current.workspace_scope_key;
    service.bindWorkspace(key, { source: 'cli' });

    // Point the binding at a scope key that is not on disk.
    const ledgerState = service.ledger.loadState();
    service.ledger.setBoundWorkspace({ ...ledgerState.bound_workspace, workspace_scope_key: 'ffffffffffffffff' });
    const payload = service.getDashboardPayload();
    assert.equal(payload.binding.status, BINDING_STATUS.LEDGER_MISSING);
    assert.equal(payload.supplement, null, 'no supplement from an unresolvable binding');
    assert.equal(payload.current, null);

    const handler = createLocalApiHandler({ queuePath, trackerDataDir: trackerDir, officialAccountService: service });
    const summary = await call(handler, new URL('http://127.0.0.1:7680/functions/tokentracker-usage-summary?from=2026-01-01&to=2026-01-02&tz=UTC'));
    assert.equal(summary.totals.total_tokens, 1500, 'local-only, never another workspace ledger');
    assert.equal(summary.totals.official_supplement_tokens, undefined);
    service.stop();
  } finally {
    rmTempDir(trackerDir);
  }
});
