'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { parseRolloutIncremental } = require('../src/lib/rollout');
const { createCodexProvenanceCapture } = require('../src/lib/codex-provenance-capture');
const {
  FUSION_CONTRACT_SCHEMA_VERSION,
  VIEWS,
  OFFICIAL_UNAVAILABLE_DIMENSIONS,
  buildFusionDataContract,
  buildLocalStatisticsDataContract,
} = require('../src/lib/official-account/data-contract');
const { computeFusion, computeFusionSet, FUSION_STATUS } = require('../src/lib/official-account/fusion');
const { OfficialAccountSyncService } = require('../src/lib/official-account/sync-service');
const { SessionProvenanceStore } = require('../src/lib/official-account/provenance-store');
const { ProvenanceUsageStore } = require('../src/lib/official-account/provenance-usage');
const { readLocalLedgerFusionRows } = require('../src/lib/official-account/fusion-input');
const { Readable } = require('node:stream');
const { accountAliasFor } = require('../src/lib/official-account/provenance');

const REDACTED_ROLLOUT = path.join(__dirname, 'fixtures', 'tt-oai-v2', 'codex-rollout-redacted-20261216.jsonl');

test('W10 local statistics contract is stable, additive and never includes official activity', () => {
  const a = buildLocalStatisticsDataContract();
  const b = buildLocalStatisticsDataContract();
  assert.deepEqual(a, b);
  assert.equal(a.schema_version, FUSION_CONTRACT_SCHEMA_VERSION);
  assert.equal(a.statistics_scope, 'local_ledger_only');
  assert.equal(a.fusion_status, null);
  assert.equal(a.evaluated_period, null);
  for (const dimension of OFFICIAL_UNAVAILABLE_DIMENSIONS) {
    assert.equal(a.official_attribution_dimensions[dimension], false);
  }
  assert.deepEqual(Object.keys(a.views).sort(), Object.keys(VIEWS).sort());
  for (const [name, view] of Object.entries(a.views)) {
    assert.equal(view.official_included_in_view, false);
    assert.equal(view.fusion_applied, false);
    if (VIEWS[name].fusion_capable) {
      assert.equal(view.basis, 'local_ledger_with_independent_official_ledger');
    } else {
      assert.equal(view.basis, 'local_ledger');
    }
  }
  // Every view with more specific local semantics stays local.
  assert.equal(a.views.today.basis, 'local_ledger_with_independent_official_ledger');
  assert.equal(a.views.model_breakdown.reason, 'official_has_no_model_dimension');
  assert.equal(a.views.heatmap.reason, 'official_has_no_hourly_dimension');
});

test('W10 fusion contract distinguishes exact, range and independent outcomes per view', () => {
  const independent = buildFusionDataContract(null);
  assert.equal(independent.views.lifetime.official_included_in_view, false);

  const range = buildFusionDataContract({
    status: 'bounded',
    official_included: true,
    lower_bound_tokens: '100',
    upper_bound_tokens: '120',
  }, { evaluatedPeriod: 'lifetime' });
  assert.equal(range.views.lifetime.basis, 'local_ledger_with_separate_fusion_range');
  assert.equal(range.views.lifetime.official_included_in_view, false);
  assert.equal(range.views.today.basis, 'local_ledger_with_separate_fusion_range');

  const exactLifetime = buildFusionDataContract({
    status: 'exact',
    official_included: true,
  }, { evaluatedPeriod: 'lifetime' });
  assert.equal(exactLifetime.views.lifetime.basis, 'fused_exact');
  assert.equal(exactLifetime.views.lifetime.official_included_in_view, true);
  assert.equal(exactLifetime.views.today.basis, 'local_ledger_with_separate_fusion_exact');
  assert.equal(exactLifetime.views.today.reason, 'fusion_exact_evaluated_for_lifetime_only');

  const exact7d = buildFusionDataContract({
    status: 'exact',
    official_included: true,
  }, { evaluatedPeriod: '7d' });
  assert.equal(exact7d.views.last_7_days.basis, 'fused_exact');
  assert.equal(exact7d.views.lifetime.basis, 'local_ledger_with_separate_fusion_exact');
  assert.equal(exact7d.views.lifetime.reason, 'fusion_exact_evaluated_for_7d_only');
});

function eligibleOfficial(overrides = {}) {
  return {
    workspace_scope_key: 'workspace-a',
    account_alias: 'aaaaaaaaaaaa',
    identity_stability: 'verified',
    merge_blocked_reason: null,
    trust_state: 'verified_official',
    timezone_status: 'utc_verified',
    date_alignment: 'verified',
    history_window_guaranteed: true,
    missing_days_within_window: 0,
    stale: false,
    window_start: '2026-01-05',
    window_end: '2026-01-10',
    daily: [{ date: '2026-01-05', tokens: '100' }],
    lifetime_tokens: '100',
    ...overrides,
  };
}

test('W10 fusion fail-closed: missing workspace partition is withheld and unguaranteed outside-window bound stays in upper band', () => {
  const partitionedMissing = computeFusionSet({
    officials: [eligibleOfficial()],
    localRowsByWorkspace: new Map([['other-workspace', []]]),
  });
  assert.equal(partitionedMissing.per_workspace.length, 1);
  assert.equal(partitionedMissing.per_workspace[0].result.status, FUSION_STATUS.HOLD_WORKSPACE_UNPARTITIONED);
  assert.equal(partitionedMissing.per_workspace[0].result.exact_total_tokens, null);
  assert.ok(partitionedMissing.per_workspace[0].result.reasons.includes('local_rows_for_workspace_missing'));

  const outsideBoundRows = [{ date: '2026-01-01', component: 'local_codex_first_party_bound', tokens: '30' }];
  const atRisk = computeFusion({
    official: eligibleOfficial({ history_window_guaranteed: false }),
    localRows: outsideBoundRows,
  });
  assert.equal(atRisk.status, FUSION_STATUS.BOUNDED);
  assert.equal(atRisk.lower_bound_tokens, '100');
  assert.equal(atRisk.upper_bound_tokens, '130');
  assert.equal(atRisk.exact_total_tokens, null);
  // The upper-bound band is not "inside window" only: when coverage is not
  // guaranteed it includes outside-window first-party bound usage at risk.
  assert.equal(atRisk.breakdown.local_unverified_overlap_at_risk, '30');
  assert.equal(atRisk.breakdown.local_risky_inside_window, undefined);
  assert.equal(atRisk.unreconciled_tokens, '30');
  assert.equal(
    (BigInt(atRisk.upper_bound_tokens) - BigInt(atRisk.lower_bound_tokens)).toString(),
    atRisk.breakdown.local_unverified_overlap_at_risk
  );

  const guaranteed = computeFusion({
    official: eligibleOfficial({ history_window_guaranteed: true }),
    localRows: outsideBoundRows,
  });
  assert.equal(guaranteed.status, FUSION_STATUS.EXACT);
  assert.equal(guaranteed.exact_total_tokens, '130');

  // TT-OAI-V3 W03: identity stability / merge eligibility only block exact
  // merge. The official ledger still enters a conservative range (lower bound),
  // and `exact` stays null.
  const unstable = computeFusion({
    official: eligibleOfficial({ identity_stability: 'unverified' }),
    localRows: [],
  });
  assert.equal(unstable.status, FUSION_STATUS.BOUNDED);
  assert.equal(unstable.official_included, true);
  assert.equal(unstable.exact_total_tokens, null);
  assert.equal(unstable.lower_bound_tokens, unstable.upper_bound_tokens);
  assert.ok(unstable.reasons.includes('official_identity_stability_not_verified'));

  const blocked = computeFusion({
    official: eligibleOfficial({ merge_blocked_reason: 'workspace_or_member_identity_not_proven' }),
    localRows: [],
  });
  assert.equal(blocked.status, FUSION_STATUS.BOUNDED);
  assert.equal(blocked.official_included, true);
  assert.equal(blocked.exact_total_tokens, null);
  assert.ok(blocked.reasons.includes('official_identity_merge_blocked'));
});

test('W10 local provider error/missing/not_configured never fuses as if local usage were zero', () => {
  const cleanView = {
    workspace_scope_key: 'ws1',
    trust_state: 'verified_official',
    official_timezone_status: 'utc_verified',
    stale: false,
    identity_stability: 'verified',
    merge_blocked_reason: null,
    daily: [{ date: '2026-01-05', tokens: '1000' }],
    summary: { lifetime_tokens: '1000' },
    coverage: { windowStart: '2026-01-05', windowEnd: '2026-01-05', historyWindowGuaranteed: true, missingDaysWithinWindow: 0 },
    revision: { pending_confirmation: false },
  };
  const rawView = { workspace_scope_key: 'ws1', snapshot: { identity: { account_alias: 'aaaaaaaaaaaa' } } };
  const cases = [
    { provider: () => ({ rows: [], source: 'error', signature: null }), source: 'error' },
    { provider: () => ({ rows: [], source: 'missing', signature: null }), source: 'missing' },
    { provider: () => ({ rows: [], source: 'not_configured', signature: null }), source: 'not_configured' },
    { provider: () => { throw new Error('boom'); }, source: 'error' },
  ];
  delete require.cache[require.resolve('../src/lib/official-account/sync-service')];
  for (const item of cases) {
    const mock = { localFusionRowsProvider: item.provider, _fusionCache: null };
    const result = OfficialAccountSyncService.prototype._buildFusionPreview.call(mock, cleanView, rawView, [rawView]);
    assert.equal(result.status, 'independent_only', item.source);
    assert.equal(result.official_included, false);
    assert.equal(result.exact_total_tokens, null);
    assert.equal(result.lower_bound_tokens, null);
    assert.equal(result.local_source, item.source);
    assert.ok(result.reasons.includes('local_ledger_unavailable'));
  }
});

test('W10 statistics endpoints expose the contract only on explicit opt-in without changing default responses', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-oai-v2-w10-endpoints-'));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  try {
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    const trackerDir = path.join(home, '.tokentracker', 'tracker');
    fs.mkdirSync(trackerDir, { recursive: true });
    fs.writeFileSync(path.join(trackerDir, 'config.json'), JSON.stringify({ machineId: 'w10-test', installedAt: '2026-01-01T00:00:00.000Z' }));
    const queuePath = path.join(trackerDir, 'queue.jsonl');
    fs.writeFileSync(queuePath, `${JSON.stringify({
      source: 'claude', model: 'claude-sonnet-4', hour_start: '2026-01-02T12:00:00.000Z',
      input_tokens: 10, total_tokens: 10, billable_total_tokens: 10, conversation_count: 1,
    })}\n`);
    const { createLocalApiHandler } = require('../src/lib/local-api');
    const handler = createLocalApiHandler({ queuePath });
    const call = async (route) => {
      const req = Object.assign(Readable.from([]), { method: 'GET', url: route, headers: { host: 'localhost' } });
      const chunks = [];
      const res = { statusCode: 200, setHeader() {}, writeHead(code) { this.statusCode = code; }, end(push) { if (push) chunks.push(push); } };
      await handler(req, res, new URL(`http://localhost${route}`));
      return JSON.parse(chunks.join('') || 'null');
    };
    for (const route of [
      '/functions/tokentracker-usage-summary?from=2026-01-01&to=2026-01-31&tz=UTC',
      '/functions/tokentracker-usage-daily?from=2026-01-01&to=2026-01-31&tz=UTC',
      '/functions/tokentracker-usage-hourly?day=2026-01-02&tz=UTC',
      '/functions/tokentracker-usage-monthly?from=2026-01-01&to=2026-01-31&tz=UTC',
      '/functions/tokentracker-usage-heatmap?weeks=4&tz=UTC',
      '/functions/tokentracker-usage-model-breakdown?from=2026-01-01&to=2026-01-31&tz=UTC',
    ]) {
      const plain = await call(route);
      assert.equal('data_contract' in plain, false, `default response unchanged: ${route}`);
      const sep = route.includes('?') ? '&' : '?';
      const withContract = await call(`${route}${sep}include_data_contract=1`);
      assert.deepEqual(withContract.data_contract, buildLocalStatisticsDataContract(), route);
      const { data_contract: _omit, ...rest } = withContract;
      assert.deepEqual(rest, plain, `opt-in only adds data_contract: ${route}`);
    }
  } finally {
    if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME;
    if (saved.USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = saved.USERPROFILE;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('W11 redacted real-shape Codex rollout sample yields two provenance segments and no sensitive leakage', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-oai-v2-w11-redacted-'));
  try {
    const codexHome = path.join(root, '.codex');
    fs.mkdirSync(codexHome, { recursive: true });
    const configPath = path.join(codexHome, 'config.toml');
    fs.writeFileSync(configPath, [
      'preferred_auth_method = "chatgpt"',
      'model_provider = "openai"',
      '[model_providers.custom]',
      'name = "Vendor"',
      'base_url = "https://user:redacted-secret@api.vendor.example/v1?token=redacted-query"',
      'requires_openai_auth = false',
      'wire_api = "responses"',
    ].join('\n'), 'utf8');
    const old = Date.parse('2026-12-15T00:00:00.000Z') / 1000;
    fs.utimesSync(configPath, old, old);

    const rolloutPath = path.join(codexHome, 'sessions', '2026', '12', '16', 'rollout-redacted.jsonl');
    fs.mkdirSync(path.dirname(rolloutPath), { recursive: true });
    fs.copyFileSync(REDACTED_ROLLOUT, rolloutPath);

    const dataDir = path.join(root, 'tracker', 'official-account');
    const queuePath = path.join(root, 'tracker', 'queue.jsonl');
    const cursors = { version: 1, files: {}, hourly: { version: 1, buckets: {}, groupQueued: {} }, codexHashes: [] };
    const capture = createCodexProvenanceCapture({
      dataDir,
      codexHome,
      officialAccountAlias: accountAliasFor('11111111-1111-4111-8111-111111111111'),
    });
    const result = await parseRolloutIncremental({
      rolloutFiles: [{ path: rolloutPath, source: 'codex' }],
      cursors,
      queuePath,
      provenanceCapture: capture,
    });
    assert.equal(result.eventsAggregated, 2);
    const store = new SessionProvenanceStore({ dataDir });
    const records = [...store.readAll().values()];
    assert.equal(records.length, 2);
    assert.deepEqual(records.map((r) => r.provenance_class).sort(), ['first_party_openai_bound', 'third_party_provider']);
    const events = new ProvenanceUsageStore({ dataDir }).readAll();
    assert.equal(events.length, 2);
    assert.equal(events.reduce((sum, e) => sum + Number(e.total_tokens), 0), 250);

    const persisted = [
      fs.readFileSync(path.join(dataDir, 'session-provenance.jsonl'), 'utf8'),
      fs.readFileSync(path.join(dataDir, 'codex-provenance-usage.jsonl'), 'utf8'),
      fs.readFileSync(path.join(dataDir, 'provider-profile-snapshots.jsonl'), 'utf8'),
      fs.readFileSync(queuePath, 'utf8'),
    ].join('\n');
    for (const forbidden of ['redacted-secret', 'redacted-query', 'api.vendor.example', 'C:\\\\workspace']) {
      assert.equal(persisted.includes(forbidden), false, forbidden);
    }
    const rows = readLocalLedgerFusionRows(queuePath, {
      provenanceDir: dataDir,
      officialAccountAlias: accountAliasFor('11111111-1111-4111-8111-111111111111'),
    });
    assert.equal(rows.rows.length, 2);
    assert.deepEqual(rows.rows.map((r) => r.component).sort(), ['local_codex_first_party_bound', 'local_codex_third_party']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});