'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { parseRolloutIncremental } = require('../src/lib/rollout');
const {
  parseConfigTomlRouting,
  buildSnapshotFromConfigText,
  discoverCodexProfileSnapshots,
  createCodexProvenanceCapture,
} = require('../src/lib/codex-provenance-capture');
const {
  SessionProvenanceStore,
  resolveProviderProfileAt,
} = require('../src/lib/official-account/provenance-store');
const {
  ProvenanceUsageStore,
  resolveSnapshotEvidenceAt,
} = require('../src/lib/official-account/provenance-usage');
const { accountAliasFor } = require('../src/lib/official-account/provenance');
const { readLocalLedgerFusionRows } = require('../src/lib/official-account/fusion-input');

const OWN_ACCOUNT_ID = '367f7b71-6a60-4c65-9e1b-ffdfeffcd8c7';
const OTHER_ACCOUNT_ID = '4a0d02f5-055d-4d57-b0ff-0963c8a40d71';
const OWN_ALIAS = accountAliasFor(OWN_ACCOUNT_ID);

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function setMtime(filePath, iso) {
  const ms = Date.parse(iso) / 1000;
  fs.utimesSync(filePath, ms, ms);
}

function usage(total) {
  return {
    input_tokens: total,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: total,
  };
}

function sessionMetaLine({ ts, sessionId, modelProvider, creatorAccountId }) {
  return JSON.stringify({
    type: 'session_meta',
    timestamp: ts,
    payload: {
      timestamp: ts,
      id: sessionId,
      session_id: sessionId,
      model_provider: modelProvider,
      creator_account_id: creatorAccountId,
      cwd: 'C:\\work\\demo',
      account_scoped: true,
    },
  });
}

function tokenCountLine({ ts, lastTokens, totalTokens }) {
  return JSON.stringify({
    type: 'event_msg',
    timestamp: ts,
    payload: {
      type: 'token_count',
      info: {
        last_token_usage: usage(lastTokens),
        total_token_usage: usage(totalTokens),
      },
    },
  });
}

function freshCursors() {
  return {
    version: 1,
    files: {},
    hourly: { version: 1, buckets: {}, groupQueued: {} },
    codexHashes: [],
  };
}

function writeRollout(codexHome, fileName, lines) {
  const dir = path.join(codexHome, 'sessions', '2026', '12', '05');
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, fileName);
  fs.writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
  return filePath;
}

test('W08 config parser extracts routing evidence only and never leaks credentials or header tables', () => {
  const config = [
    'model_provider = "custom"',
    'model = "gpt-6"',
    '[model_providers.custom]',
    'name = "OpenAI"',
    'base_url = "https://user:secret@api.vendor.example/v1?token=abc#frag"',
    'requires_openai_auth = false',
    'wire_api = "responses"',
    'api_key = "sk-never-read"',
    '[model_providers.custom.http_headers]',
    'Authorization = "Bearer never-read"',
    '[model_providers.custom.env_http_headers]',
    'X-Key = "ENV_NAME"',
  ].join('\n');
  const routing = parseConfigTomlRouting(config);
  assert.equal(routing.model_provider, 'custom');
  assert.deepEqual(Object.keys(routing.providers), ['custom']);
  assert.deepEqual(Object.keys(routing.providers.custom).sort(), ['base_url', 'name', 'requires_openai_auth', 'wire_api']);
  assert.equal(JSON.stringify(routing).includes('sk-never-read'), false);
  assert.equal(JSON.stringify(routing).includes('never-read'), false);

  const snapshot = buildSnapshotFromConfigText({
    text: config,
    capturedAt: '2026-11-01T00:00:00.000Z',
    source: 'config_file_mtime'
  });
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes('api.vendor.example'), false);
  assert.equal(serialized.includes('user:secret'), false);
  assert.equal(serialized.includes('token=abc'), false);
  assert.equal(snapshot.providers.custom.endpoint_kind, 'third_party_host');

  const official = buildSnapshotFromConfigText({
    text: 'preferred_auth_method = "chatgpt"\nmodel_provider = "openai"\n',
    capturedAt: '2026-12-10T00:00:00.000Z',
    source: 'config_file_mtime'
  });
  assert.equal(official.providers.openai.endpoint_kind, 'official_default');
  assert.equal(official.providers.openai.requires_openai_auth, true);

  // A bare built-in openai selection without explicit auth mode is ambiguous
  // between ChatGPT plan and OpenAI API-key billing: stay unknown.
  const bareOpenAi = buildSnapshotFromConfigText({
    text: 'model_provider = "openai"\n',
    capturedAt: '2026-12-10T00:00:00.000Z',
    source: 'config_file_mtime'
  });
  assert.equal(bareOpenAi, null);
  const apiKeyOpenAi = buildSnapshotFromConfigText({
    text: 'preferred_auth_method = "apikey"\nmodel_provider = "openai"\n',
    capturedAt: '2026-12-10T00:00:00.000Z',
    source: 'config_file_mtime'
  });
  assert.equal(apiKeyOpenAi.providers.openai.endpoint_kind, 'unknown');
  assert.equal(apiKeyOpenAi.providers.openai.requires_openai_auth, false);

  const none = buildSnapshotFromConfigText({
    text: '[features]\nfoo = true\n',
    capturedAt: '2026-12-10T00:00:00.000Z',
    source: 'config_file_mtime'
  });
  assert.equal(none, null);
});

test('W08 snapshot evidence uses only snapshots captured at or before the session and ignores locked files', () => {
  const home = tempDir('tt-oai-w08-home-');
  try {
    const backup = path.join(home, 'config.toml.2026-11-01.bak');
    fs.writeFileSync(backup, 'model_provider = "custom"\n[model_providers.custom]\nbase_url = "https://api.vendor.example/v1"\n', 'utf8');
    setMtime(backup, '2026-11-01T00:00:00.000Z');
    const current = path.join(home, 'config.toml');
    fs.writeFileSync(current, 'preferred_auth_method = "chatgpt"\nmodel_provider = "openai"\n', 'utf8');
    setMtime(current, '2026-12-10T00:00:00.000Z');
    const locked = path.join(home, 'config.toml.lock');
    fs.writeFileSync(locked, 'preferred_auth_method = "chatgpt"\nmodel_provider = "openai"\n', 'utf8');
    setMtime(locked, '2026-10-01T00:00:00.000Z');

    const snapshots = discoverCodexProfileSnapshots({ codexHome: home });
    assert.equal(snapshots.length, 2);
    assert.deepEqual(snapshots.map((s) => s.captured_at), [
      '2026-11-01T00:00:00.000Z',
      '2026-12-10T00:00:00.000Z',
    ]);

    const early = resolveSnapshotEvidenceAt({ snapshots, modelProvider: 'custom', timestampIso: '2026-10-15T00:00:00.000Z' });
    assert.equal(early.available, false);
    assert.equal(early.endpoint.kind, 'unknown');
    const mid = resolveSnapshotEvidenceAt({ snapshots, modelProvider: 'custom', timestampIso: '2026-11-15T00:00:00.000Z' });
    assert.equal(mid.available, true);
    assert.equal(mid.endpoint.kind, 'third_party_host');
    assert.equal(mid.captured_at, '2026-11-01T00:00:00.000Z');
    // At 12-15 the latest snapshot (12-10) only defines `openai`; the custom
    // slot disappeared, so a custom session cannot borrow the older profile.
    const lateCustom = resolveSnapshotEvidenceAt({ snapshots, modelProvider: 'custom', timestampIso: '2026-12-15T00:00:00.000Z' });
    assert.equal(lateCustom.available, false);
    assert.equal(lateCustom.endpoint.kind, 'unknown');
    const lateOpenAi = resolveSnapshotEvidenceAt({ snapshots, modelProvider: 'openai', timestampIso: '2026-12-15T00:00:00.000Z' });
    assert.equal(lateOpenAi.endpoint.kind, 'official_default');
    assert.equal(resolveProviderProfileAt({ snapshots, timestampIso: '2026-12-15T00:00:00.000Z' }).captured_at, '2026-12-10T00:00:00.000Z');

    // A copied backup whose mtime is later than the live config must never
    // override the primary config.toml as session-time evidence.
    const lateBackup = path.join(home, 'config.toml.copy.bak');
    fs.writeFileSync(lateBackup, 'model_provider = "custom"\n[model_providers.custom]\nbase_url = "https://api.vendor.example/v1"\n', 'utf8');
    setMtime(lateBackup, '2026-12-20T00:00:00.000Z');
    const withLateBackup = discoverCodexProfileSnapshots({ codexHome: home });
    const afterCopy = resolveSnapshotEvidenceAt({ snapshots: withLateBackup, modelProvider: 'openai', timestampIso: '2026-12-25T00:00:00.000Z' });
    assert.equal(afterCopy.available, true);
    assert.equal(afterCopy.endpoint.kind, 'official_default');
    assert.equal(afterCopy.captured_at, '2026-12-10T00:00:00.000Z');
    assert.equal(resolveProviderProfileAt({ snapshots: withLateBackup, timestampIso: '2026-12-25T00:00:00.000Z' }).captured_at, '2026-12-10T00:00:00.000Z');

    // Keys inside non-top-level tables (e.g. [profiles.*]) are not routing
    // evidence and must never synthesize an official provider snapshot.
    assert.deepEqual(parseConfigTomlRouting('[profiles.custom]\nmodel_provider = "openai"\npreferred_auth_method = "chatgpt"\n'), { model_provider: null, auth_method: null, providers: {} });
    assert.equal(buildSnapshotFromConfigText({
      text: '[profiles.custom]\nmodel_provider = "openai"\npreferred_auth_method = "chatgpt"\n[model_providers.custom.http_headers]\nmodel_provider = "openai"\n',
      capturedAt: '2026-12-10T00:00:00.000Z',
    }), null);
    // A real provider table after an ignored profile table still parses.
    const afterProfile = parseConfigTomlRouting('[profiles.custom]\nmodel_provider = "openai"\n[model_providers.custom]\nname = "Vendor"\nbase_url = "https://api.vendor.example/v1"\n');
    assert.equal(afterProfile.model_provider, null);
    assert.equal(afterProfile.providers.custom.base_url, 'https://api.vendor.example/v1');
  } finally {
    rmDir(home);
  }
});

test('W08 Codex collector captures session-time provenance, handles identity changes and never writes attribution into the queue', async () => {
  const root = tempDir('tt-oai-w08-capture-');
  try {
    const codexHome = path.join(root, '.codex');
    fs.mkdirSync(codexHome, { recursive: true });
    const backup = path.join(codexHome, 'config.toml.2026-11-01.bak');
    fs.writeFileSync(backup, [
      'model_provider = "custom"',
      '[model_providers.custom]',
      'name = "OpenAI"',
      'base_url = "https://user:topsecret@api.vendor.example/v1?token=abc"',
      'requires_openai_auth = false',
      'wire_api = "responses"',
      '[model_providers.custom.http_headers]',
      'Authorization = "Bearer header-secret"',
    ].join('\n'), 'utf8');
    setMtime(backup, '2026-11-01T00:00:00.000Z');
    const current = path.join(codexHome, 'config.toml');
    fs.writeFileSync(current, 'preferred_auth_method = "chatgpt"\nmodel_provider = "openai"\n', 'utf8');
    setMtime(current, '2026-12-10T00:00:00.000Z');

    const sessionId = '11111111-2222-4333-8444-555555555555';
    const rolloutPath = writeRollout(codexHome, `rollout-2026-12-05T00-00-00-${sessionId}.jsonl`, [
      sessionMetaLine({ ts: '2026-12-05T00:00:00.000Z', sessionId, modelProvider: 'custom', creatorAccountId: OWN_ACCOUNT_ID }),
      tokenCountLine({ ts: '2026-12-05T01:00:00.000Z', lastTokens: 100, totalTokens: 100 }),
      sessionMetaLine({ ts: '2026-12-12T00:00:00.000Z', sessionId, modelProvider: 'openai', creatorAccountId: OWN_ACCOUNT_ID }),
      tokenCountLine({ ts: '2026-12-12T01:00:00.000Z', lastTokens: 40, totalTokens: 140 }),
    ]);

    const dataDir = path.join(root, 'tracker', 'official-account');
    const queuePath = path.join(root, 'tracker', 'queue.jsonl');
    const cursors = freshCursors();
    const capture = createCodexProvenanceCapture({ dataDir, codexHome, officialAccountAlias: OWN_ALIAS });
    const parseResult = await parseRolloutIncremental({
      rolloutFiles: [{ path: rolloutPath, source: 'codex' }],
      cursors,
      queuePath,
      provenanceCapture: capture,
    });
    assert.equal(parseResult.eventsAggregated, 2);
    assert.ok(cursors.files[rolloutPath].codexProvenanceContext);

    const store = new SessionProvenanceStore({ dataDir });
    const usageStore = new ProvenanceUsageStore({ dataDir });
    const records = [...store.readAll().values()];
    assert.equal(records.length, 2);
    assert.equal(records.every((r) => r.session_id === sessionId), true);
    const classes = records.map((r) => r.provenance_class).sort();
    assert.deepEqual(classes, ['first_party_openai_bound', 'third_party_provider']);
    const thirdParty = records.find((r) => r.provenance_class === 'third_party_provider');
    const firstParty = records.find((r) => r.provenance_class === 'first_party_openai_bound');
    assert.equal(thirdParty.endpoint_kind, 'third_party_host');
    assert.equal(thirdParty.billing_entity, 'third_party_provider');
    assert.equal(thirdParty.account_binding, 'matched');
    assert.equal(thirdParty.model_identity, null);
    assert.equal(thirdParty.workspace_identity, 'unbound');
    assert.equal(firstParty.endpoint_kind, 'official_default');
    assert.equal(firstParty.billing_entity, 'openai_official_account');
    assert.equal(firstParty.provider_profile_evidence.captured_at, '2026-12-10T00:00:00.000Z');

    const persisted = [
      fs.readFileSync(store.filePath, 'utf8'),
      fs.readFileSync(usageStore.filePath, 'utf8'),
      fs.readFileSync(path.join(dataDir, 'provider-profile-snapshots.jsonl'), 'utf8'),
      fs.readFileSync(queuePath, 'utf8'),
    ].join('\n');
    for (const forbidden of ['topsecret', 'header-secret', 'token=abc', 'api.vendor.example', 'user:topsecret', '"base_url":']) {
      assert.equal(persisted.includes(forbidden), false, forbidden);
    }
    assert.equal(fs.readFileSync(queuePath, 'utf8').includes('provenance'), false);

    const events = usageStore.readAll();
    assert.equal(events.length, 2);
    assert.equal(events.find((e) => e.date_utc === '2026-12-05').total_tokens, '100');
    assert.equal(events.find((e) => e.date_utc === '2026-12-12').total_tokens, '40');

    const rows = readLocalLedgerFusionRows(queuePath, { provenanceStore: store, usageStore, officialAccountAlias: OWN_ALIAS });
    assert.deepEqual(rows.rows, [
      { date: '2026-12-05', component: 'local_codex_third_party', tokens: '100' },
      { date: '2026-12-12', component: 'local_codex_first_party_bound', tokens: '40' },
    ]);
    assert.equal(rows.attribution.joined_events, 2);
  } finally {
    rmDir(root);
  }
});

test('W08 Codex collector restores provenance context across incremental resume', async () => {
  const root = tempDir('tt-oai-w08-resume-');
  try {
    const codexHome = path.join(root, '.codex');
    fs.mkdirSync(codexHome, { recursive: true });
    const current = path.join(codexHome, 'config.toml');
    fs.writeFileSync(current, 'preferred_auth_method = "chatgpt"\nmodel_provider = "openai"\n', 'utf8');
    setMtime(current, '2026-12-01T00:00:00.000Z');
    const sessionId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const rolloutPath = writeRollout(codexHome, `rollout-2026-12-05T00-00-00-${sessionId}.jsonl`, [
      sessionMetaLine({ ts: '2026-12-05T00:00:00.000Z', sessionId, modelProvider: 'openai', creatorAccountId: OWN_ACCOUNT_ID }),
      tokenCountLine({ ts: '2026-12-05T01:00:00.000Z', lastTokens: 10, totalTokens: 10 }),
    ]);
    const dataDir = path.join(root, 'tracker', 'official-account');
    const queuePath = path.join(root, 'tracker', 'queue.jsonl');
    const cursors = freshCursors();
    const capture1 = createCodexProvenanceCapture({ dataDir, codexHome, officialAccountAlias: OWN_ALIAS });
    await parseRolloutIncremental({ rolloutFiles: [{ path: rolloutPath, source: 'codex' }], cursors, queuePath, provenanceCapture: capture1 });
    assert.equal(cursors.files[rolloutPath].codexProvenanceContext.provenance_class, 'first_party_openai_bound');

    // Append a new turn without repeating session_meta; resumed parse must keep the session's provenance.
    fs.appendFileSync(rolloutPath, `${tokenCountLine({ ts: '2026-12-05T02:00:00.000Z', lastTokens: 15, totalTokens: 25 })}\n`, 'utf8');
    const capture2 = createCodexProvenanceCapture({ dataDir, codexHome, officialAccountAlias: OWN_ALIAS });
    await parseRolloutIncremental({ rolloutFiles: [{ path: rolloutPath, source: 'codex' }], cursors, queuePath, provenanceCapture: capture2 });
    const events = new ProvenanceUsageStore({ dataDir }).readAll();
    assert.equal(events.length, 2);
    assert.equal(new Set(events.map((e) => e.provenance_id)).size, 1);
    assert.equal(events.every((e) => e.total_tokens === '10' || e.total_tokens === '15'), true);
    const store = new SessionProvenanceStore({ dataDir });
    assert.equal([...store.readAll().values()].length, 1);
    assert.equal(store.get(sessionId).provenance_class, 'first_party_openai_bound');
  } finally {
    rmDir(root);
  }
});

test('W08 Codex collector keeps no-session_meta usage as unknown and flush/replay is idempotent', async () => {
  const root = tempDir('tt-oai-w08-unknown-');
  try {
    const codexHome = path.join(root, '.codex');
    fs.mkdirSync(codexHome, { recursive: true });
    const rolloutPath = writeRollout(codexHome, 'rollout-2026-12-05T00-00-00-ffffffff-1111-4222-8333-444444444444.jsonl', [
      tokenCountLine({ ts: '2026-12-05T03:00:00.000Z', lastTokens: 50, totalTokens: 50 }),
    ]);
    const dataDir = path.join(root, 'tracker', 'official-account');
    const queuePath = path.join(root, 'tracker', 'queue.jsonl');
    const cursors = freshCursors();
    const capture = createCodexProvenanceCapture({ dataDir, codexHome, officialAccountAlias: OWN_ALIAS });
    await parseRolloutIncremental({ rolloutFiles: [{ path: rolloutPath, source: 'codex' }], cursors, queuePath, provenanceCapture: capture });
    const firstFlush = capture.flush();
    assert.equal(firstFlush.records.stored, 0);
    assert.equal(firstFlush.usage_events.stored, 0);

    const store = new SessionProvenanceStore({ dataDir });
    const usageStore = new ProvenanceUsageStore({ dataDir });
    const records = [...store.readAll().values()];
    assert.equal(records.length, 1);
    assert.equal(records[0].provenance_class, 'unknown');
    assert.equal(records[0].session_created_at, null);
    assert.equal(records[0].endpoint_kind, 'unknown');
    assert.equal(records[0].billing_entity, 'unknown');
    assert.equal(records[0].session_id.startsWith('unattributed:'), true);
    const events = usageStore.readAll();
    assert.equal(events.length, 1);
    assert.equal(events[0].total_tokens, '50');

    // Replay from scratch (e.g. cursor loss / crash retry) must not duplicate immutable records or usage totals.
    const replayCursors = freshCursors();
    const replayCapture = createCodexProvenanceCapture({ dataDir, codexHome, officialAccountAlias: OWN_ALIAS });
    await parseRolloutIncremental({ rolloutFiles: [{ path: rolloutPath, source: 'codex' }], cursors: replayCursors, queuePath, provenanceCapture: replayCapture });
    assert.equal(new SessionProvenanceStore({ dataDir }).readAll().size, 1);
    assert.equal(new ProvenanceUsageStore({ dataDir }).readAll().length, 1);
    assert.equal(replayCapture.flush().usage_events.stored, 0);
    const rows = readLocalLedgerFusionRows(queuePath, { provenanceStore: store, usageStore, officialAccountAlias: OWN_ALIAS });
    assert.deepEqual(rows.rows, [{ date: '2026-12-05', component: 'local_codex_unknown', tokens: '50' }]);
  } finally {
    rmDir(root);
  }
});

test('W08 Codex collector handles a provider slot absent from the session-time snapshot as unknown', async () => {
  const root = tempDir('tt-oai-w08-slot-');
  try {
    const codexHome = path.join(root, '.codex');
    fs.mkdirSync(codexHome, { recursive: true });
    const current = path.join(codexHome, 'config.toml');
    fs.writeFileSync(current, 'model_provider = "custom"\n[model_providers.custom]\nbase_url = "https://api.vendor.example/v1"\n', 'utf8');
    setMtime(current, '2026-12-01T00:00:00.000Z');
    const sessionId = '99999999-aaaa-4bbb-8ccc-dddddddddddd';
    const rolloutPath = writeRollout(codexHome, `rollout-2026-12-05T00-00-00-${sessionId}.jsonl`, [
      sessionMetaLine({ ts: '2026-12-05T00:00:00.000Z', sessionId, modelProvider: 'otherslot', creatorAccountId: OTHER_ACCOUNT_ID }),
      tokenCountLine({ ts: '2026-12-05T01:00:00.000Z', lastTokens: 20, totalTokens: 20 }),
    ]);
    const dataDir = path.join(root, 'tracker', 'official-account');
    const queuePath = path.join(root, 'tracker', 'queue.jsonl');
    const cursors = freshCursors();
    const capture = createCodexProvenanceCapture({ dataDir, codexHome, officialAccountAlias: OWN_ALIAS });
    await parseRolloutIncremental({ rolloutFiles: [{ path: rolloutPath, source: 'codex' }], cursors, queuePath, provenanceCapture: capture });
    const record = new SessionProvenanceStore({ dataDir }).get(sessionId);
    assert.equal(record.provenance_class, 'unknown');
    assert.equal(record.account_alias, accountAliasFor(OTHER_ACCOUNT_ID));
    const usage = new ProvenanceUsageStore({ dataDir }).readAll();
    assert.equal(usage.length, 1);
    const rows = readLocalLedgerFusionRows(queuePath, { provenanceDir: dataDir, officialAccountAlias: OWN_ALIAS });
    assert.deepEqual(rows.rows, [{ date: '2026-12-05', component: 'local_codex_unknown', tokens: '20' }]);
  } finally {
    rmDir(root);
  }
});

test('W08 multi-home isolation: Codex profile snapshots never leak across distinct Codex homes', () => {
  const root = tempDir('tt-oai-w08-multi-home-');
  try {
    const homeA = path.join(root, 'home-a', '.codex');
    const homeB = path.join(root, 'home-b', '.codex');
    fs.mkdirSync(homeA, { recursive: true });
    fs.mkdirSync(homeB, { recursive: true });
    const configA = path.join(homeA, 'config.toml');
    fs.writeFileSync(configA, 'preferred_auth_method = "chatgpt"\nmodel_provider = "openai"\n', 'utf8');
    setMtime(configA, '2026-11-01T00:00:00.000Z');
    const configB = path.join(homeB, 'config.toml');
    fs.writeFileSync(configB, [
      'preferred_auth_method = "chatgpt"',
      'model_provider = "openai"',
      '[model_providers.openai]',
      'base_url = "https://api.vendor.example/v1"',
    ].join('\n'), 'utf8');
    setMtime(configB, '2026-12-10T00:00:00.000Z');

    const snapshots = discoverCodexProfileSnapshots({ codexHome: homeA, codexHomes: [homeA, homeB] });
    assert.equal(snapshots.length, 2);
    const aliases = new Set(snapshots.map((snapshot) => snapshot.home_alias));
    assert.equal(aliases.size, 2);
    assert.ok([...aliases].every((alias) => typeof alias === 'string' && alias.length === 12));

    const dataDir = path.join(root, 'tracker', 'official-account');
    const capture = createCodexProvenanceCapture({ dataDir, codexHome: homeA, codexHomes: [homeA, homeB], officialAccountAlias: OWN_ALIAS });
    // Session under homeA occurs after homeB's newer config mtime; it must still
    // resolve homeA's official default profile, not homeB's third-party proxy.
    const contextA = capture.onSessionMeta({
      sessionId: 'a1a1a1a1-1111-4111-8111-111111111111',
      filePath: path.join(homeA, 'sessions', 'rollout-home-a.jsonl'),
      timestamp: '2026-12-15T00:00:00.000Z',
      modelProvider: 'openai',
      creatorAccountId: OWN_ACCOUNT_ID,
    });
    const contextB = capture.onSessionMeta({
      sessionId: 'b2b2b2b2-2222-4222-8222-222222222222',
      filePath: path.join(homeB, 'sessions', 'rollout-home-b.jsonl'),
      timestamp: '2026-12-15T00:00:00.000Z',
      modelProvider: 'openai',
      creatorAccountId: OWN_ACCOUNT_ID,
    });
    assert.equal(contextA.endpoint_kind, 'official_default');
    assert.equal(contextA.billing_entity, 'openai_official_account');
    assert.equal(contextB.endpoint_kind, 'third_party_host');
    assert.equal(contextB.billing_entity, 'third_party_provider');
    assert.notEqual(contextA.provenance_id, contextB.provenance_id);

    capture.onUsageEvent({
      source: 'codex',
      context: contextA,
      fileSessionId: 'rollout-home-a',
      eventKey: 'a1a1a1a1-1111-4111-8111-111111111111:2026-12-15T01:00:00.000Z',
      tokenTimestamp: '2026-12-15T01:00:00.000Z',
      bucketStart: '2026-12-15T01:00:00.000Z',
      model: 'gpt-5-codex',
      totalTokens: 10,
    });
    capture.onUsageEvent({
      source: 'codex',
      context: contextB,
      fileSessionId: 'rollout-home-b',
      eventKey: 'b2b2b2b2-2222-4222-8222-222222222222:2026-12-15T01:00:00.000Z',
      tokenTimestamp: '2026-12-15T01:00:00.000Z',
      bucketStart: '2026-12-15T01:00:00.000Z',
      model: 'gpt-5-codex',
      totalTokens: 20,
    });
    const flushed = capture.flush();
    assert.equal(flushed.errors, undefined);
    assert.equal(flushed.records.stored, 2);
    const stored = new SessionProvenanceStore({ dataDir });
    assert.equal(stored.get('a1a1a1a1-1111-4111-8111-111111111111').endpoint_kind, 'official_default');
    assert.equal(stored.get('b2b2b2b2-2222-4222-8222-222222222222').endpoint_kind, 'third_party_host');
  } finally {
    rmDir(root);
  }
});

test('W08/D-6 repair corrected delta supersedes same stable event instead of double counting', () => {
  const root = tempDir('tt-oai-w08-supersede-');
  try {
    const codexHome = path.join(root, '.codex');
    fs.mkdirSync(codexHome, { recursive: true });
    const current = path.join(codexHome, 'config.toml');
    fs.writeFileSync(current, 'preferred_auth_method = "chatgpt"\nmodel_provider = "openai"\n', 'utf8');
    setMtime(current, '2026-12-01T00:00:00.000Z');
    const dataDir = path.join(root, 'tracker', 'official-account');
    const capture = createCodexProvenanceCapture({ dataDir, codexHome, officialAccountAlias: OWN_ALIAS });
    const context = capture.onSessionMeta({
      fileSessionId: 'rollout-a',
      sessionId: '66666666-aaaa-4bbb-8ccc-dddddddddddd',
      timestamp: '2026-12-05T00:00:00.000Z',
      modelProvider: 'openai',
      creatorAccountId: OWN_ACCOUNT_ID,
    });
    const base = {
      context,
      fileSessionId: 'rollout-a',
      eventKey: '66666666-aaaa-4bbb-8ccc-dddddddddddd:2026-12-05T01:00:00.000Z',
      tokenTimestamp: '2026-12-05T01:00:00.000Z',
      bucketStart: '2026-12-05T01:00:00.000Z',
      model: 'gpt-5-codex',
      source: 'codex',
    };
    capture.onUsageEvent({ ...base, totalTokens: 100 });
    capture.onUsageEvent({ ...base, totalTokens: 40 });
    const flushed = capture.flush();
    assert.equal(flushed.usage_events.stored, 1);
    const events = new ProvenanceUsageStore({ dataDir }).readAll();
    assert.equal(events.length, 1);
    assert.equal(events[0].total_tokens, '40');

    // An old inflated event already on disk is superseded by a later repair append.
    const store = new ProvenanceUsageStore({ dataDir });
    store.appendEvents([{ event_key: events[0].event_key, provenance_id: events[0].provenance_id, date_utc: '2026-12-05', timestamp: events[0].timestamp, model: events[0].model, total_tokens: '70' }]);
    const afterRepair = new ProvenanceUsageStore({ dataDir }).readAll();
    assert.equal(afterRepair.length, 1);
    assert.equal(afterRepair[0].total_tokens, '70');
  } finally {
    rmDir(root);
  }
});

test('W08 provenance flush failure never blocks local Codex usage collection', async () => {
  const root = tempDir('tt-oai-w08-flush-fail-');
  try {
    const codexHome = path.join(root, '.codex');
    fs.mkdirSync(codexHome, { recursive: true });
    const current = path.join(codexHome, 'config.toml');
    fs.writeFileSync(current, 'preferred_auth_method = "chatgpt"\nmodel_provider = "openai"\n', 'utf8');
    setMtime(current, '2026-12-01T00:00:00.000Z');
    const sessionId = '55555555-aaaa-4bbb-8ccc-dddddddddddd';
    const rolloutPath = writeRollout(codexHome, `rollout-2026-12-05T00-00-00-${sessionId}.jsonl`, [
      sessionMetaLine({ ts: '2026-12-05T00:00:00.000Z', sessionId, modelProvider: 'openai', creatorAccountId: OWN_ACCOUNT_ID }),
      tokenCountLine({ ts: '2026-12-05T01:00:00.000Z', lastTokens: 90, totalTokens: 90 }),
    ]);
    const dataDir = path.join(root, 'tracker', 'official-account');
    const queuePath = path.join(root, 'tracker', 'queue.jsonl');
    const cursors = freshCursors();
    const capture = createCodexProvenanceCapture({ dataDir, codexHome, officialAccountAlias: OWN_ALIAS });
    const originalRecords = capture.stores.sessionStore.appendManyIfAbsent.bind(capture.stores.sessionStore);
    const originalEvents = capture.stores.usageStore.appendEvents.bind(capture.stores.usageStore);
    capture.stores.sessionStore.appendManyIfAbsent = () => { throw Object.assign(new Error('lock timeout'), { code: 'PROVENANCE_STORE_LOCK_TIMEOUT' }); };
    capture.stores.usageStore.appendEvents = () => { throw Object.assign(new Error('lock timeout'), { code: 'PROVENANCE_STORE_LOCK_TIMEOUT' }); };

    const diagnostics = {};
    const result = await parseRolloutIncremental({ rolloutFiles: [{ path: rolloutPath, source: 'codex' }], cursors, queuePath, diagnostics, provenanceCapture: capture });
    assert.equal(result.eventsAggregated, 1);
    assert.equal(fs.readFileSync(queuePath, 'utf8').includes('"total_tokens":90'), true);
    assert.equal(result.provenanceFlush.errors.length, 2);
    assert.equal(diagnostics.provenance_flush.error_count, 2);
    assert.equal(diagnostics.provenance_flush.pending_records, 1);
    assert.equal(diagnostics.provenance_flush.pending_usage_events, 1);
    assert.ok(diagnostics.provenance_flush.error_codes.includes('session_provenance:PROVENANCE_STORE_LOCK_TIMEOUT'));
    assert.ok(diagnostics.provenance_flush.error_codes.includes('provenance_usage:PROVENANCE_STORE_LOCK_TIMEOUT'));

    // Failed writes stay pending and succeed on a later retry instead of throwing.
    capture.stores.sessionStore.appendManyIfAbsent = originalRecords;
    capture.stores.usageStore.appendEvents = originalEvents;
    const retry = capture.flush();
    assert.equal(retry.errors, undefined);
    assert.equal(retry.usage_events.stored, 1);
    assert.equal(fs.existsSync(path.join(dataDir, 'provenance-capture-pending.json')), false);
    assert.equal(new SessionProvenanceStore({ dataDir }).get(sessionId).provenance_class, 'first_party_openai_bound');
    assert.equal(new ProvenanceUsageStore({ dataDir }).readAll().length, 1);
  } finally {
    rmDir(root);
  }
});

test('W08 failed provenance flush survives process exit through sidecar outbox and retries in a fresh capture', () => {
  const root = tempDir('tt-oai-w08-outbox-');
  try {
    const codexHome = path.join(root, '.codex');
    fs.mkdirSync(codexHome, { recursive: true });
    const current = path.join(codexHome, 'config.toml');
    fs.writeFileSync(current, 'preferred_auth_method = "chatgpt"\nmodel_provider = "openai"\n', 'utf8');
    setMtime(current, '2026-12-01T00:00:00.000Z');
    const dataDir = path.join(root, 'tracker', 'official-account');
    const capture = createCodexProvenanceCapture({ dataDir, codexHome, officialAccountAlias: OWN_ALIAS });
    const context = capture.onSessionMeta({
      sessionId: '77777777-aaaa-4bbb-8ccc-dddddddddddd',
      timestamp: '2026-12-05T00:00:00.000Z',
      modelProvider: 'openai',
      creatorAccountId: OWN_ACCOUNT_ID,
    });
    assert.ok(context && context.provenance_id);
    capture.onUsageEvent({
      source: 'codex',
      context,
      fileSessionId: 'rollout-outbox',
      eventKey: '77777777-aaaa-4bbb-8ccc-dddddddddddd:2026-12-05T01:00:00.000Z',
      tokenTimestamp: '2026-12-05T01:00:00.000Z',
      bucketStart: '2026-12-05T01:00:00.000Z',
      model: 'gpt-5-codex',
      totalTokens: 42,
    });
    capture.stores.sessionStore.appendManyIfAbsent = () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); };
    capture.stores.usageStore.appendEvents = () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); };
    const failed = capture.flush();
    assert.equal(failed.errors.length, 2);
    assert.equal(failed.pending.records, 1);
    assert.equal(failed.pending.usage_events, 1);
    const outboxPath = path.join(dataDir, 'provenance-capture-pending.json');
    assert.equal(fs.existsSync(outboxPath), true);
    const outbox = JSON.parse(fs.readFileSync(outboxPath, 'utf8'));
    assert.equal(outbox.records.length, 1);
    assert.equal(outbox.usage_events.length, 1);

    // A new process/capture restores the outbox before collecting new usage.
    const nextCapture = createCodexProvenanceCapture({ dataDir, codexHome, officialAccountAlias: OWN_ALIAS });
    const recovered = nextCapture.flush();
    assert.equal(recovered.errors, undefined);
    assert.equal(recovered.records.stored, 1);
    assert.equal(recovered.usage_events.stored, 1);
    assert.equal(recovered.pending.records, 0);
    assert.equal(recovered.pending.usage_events, 0);
    assert.equal(fs.existsSync(outboxPath), false);
    const record = new SessionProvenanceStore({ dataDir }).get('77777777-aaaa-4bbb-8ccc-dddddddddddd');
    assert.equal(record.provenance_class, 'first_party_openai_bound');
    assert.equal(new ProvenanceUsageStore({ dataDir }).readAll()[0].total_tokens, '42');
  } finally {
    rmDir(root);
  }
});

test('W08 cmdSync wires collector provenance end-to-end without touching operator data', async () => {
  const home = tempDir('tt-oai-w08-sync-');
  const saved = {};
  const keys = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'CODEX_HOME', 'TOKENTRACKER_DEVICE_TOKEN', 'TOKENTRACKER_INSFORGE_BASE_URL'];
  for (const key of keys) saved[key] = process.env[key];
  try {
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
    process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
    const codexHome = path.join(home, '.codex');
    process.env.CODEX_HOME = codexHome;
    delete process.env.TOKENTRACKER_DEVICE_TOKEN;
    delete process.env.TOKENTRACKER_INSFORGE_BASE_URL;
    fs.mkdirSync(codexHome, { recursive: true });
    const current = path.join(codexHome, 'config.toml');
    fs.writeFileSync(current, 'preferred_auth_method = "chatgpt"\nmodel_provider = "openai"\n', 'utf8');
    setMtime(current, '2026-12-01T00:00:00.000Z');
    const ownerAlias = accountAliasFor('367f7b71-6a60-4c65-9e1b-ffdfeffcd8c7');
    const snapshotDir = path.join(home, '.tokentracker', 'tracker', 'official-account', 'snapshots', '2ceae4fdb4cfc57d');
    fs.mkdirSync(snapshotDir, { recursive: true });
    fs.writeFileSync(path.join(snapshotDir, '000001-test.json'), JSON.stringify({
      captured_at: '2026-12-15T00:00:00.000Z',
      identity: { account_alias: ownerAlias }
    }), 'utf8');
    const sessionId = '12345678-1234-4234-8234-123456789abc';
    writeRollout(codexHome, `rollout-2026-12-05T00-00-00-${sessionId}.jsonl`, [
      sessionMetaLine({ ts: '2026-12-05T00:00:00.000Z', sessionId, modelProvider: 'openai', creatorAccountId: '367f7b71-6a60-4c65-9e1b-ffdfeffcd8c7' }),
      tokenCountLine({ ts: '2026-12-05T01:00:00.000Z', lastTokens: 77, totalTokens: 77 }),
    ]);
    const { cmdSync } = require('../src/commands/sync');
    await cmdSync(['--auto', '--from-notify', '--source=codex']);
    const dataDir = path.join(home, '.tokentracker', 'tracker', 'official-account');
    const store = new SessionProvenanceStore({ dataDir });
    const record = store.get(sessionId);
    assert.ok(record, 'provenance record should be captured by sync');
    assert.equal(record.provenance_class, 'first_party_openai_bound');
    assert.equal(record.account_binding, 'matched');
    const usage = new ProvenanceUsageStore({ dataDir }).readAll();
    assert.equal(usage.length, 1);
    assert.equal(usage[0].total_tokens, '77');
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmDir(home);
  }
});