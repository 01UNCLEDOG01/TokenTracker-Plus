'use strict';

/**
 * TT-OAI-V5 regression: the official-supplement -> upload-queue bridge must be
 * loadable from the paths it claims.
 *
 * 2026-12-21 incident: the module required `./settlement-cost`, a file that
 * does not exist anywhere in the tree (the function lives in
 * `../official-account/settlement-cost`). Requiring the bridge threw
 * MODULE_NOT_FOUND, so `sync` aborted before it ever queued an OpenAI row — the
 * Windows machine's 13.38B-token supplement stayed local-only and the cloud
 * aggregate looked short by roughly $7.5k. A require-level test catches that
 * class of breakage without standing up a whole sync run.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const bridge = require('../src/lib/sync/openai-supplement-cloud');

test('the bridge module loads and exposes its row builders', () => {
  assert.equal(bridge.SOURCE, 'openai');
  assert.equal(bridge.MODEL, 'OpenAI');
  for (const name of [
    'buildOpenAiSupplementRow',
    'buildOpenAiSupplementRows',
    'buildSupplementCostPlan',
    'persistOpenAiSupplementCloudRows',
    'loadCostEvidenceRows',
    'rowDayKey',
  ]) {
    assert.equal(typeof bridge[name], 'function', `${name} must be exported`);
  }
});

test('one supplement day becomes an ordinary hourly row carrying the value', () => {
  const row = bridge.buildOpenAiSupplementRow('2026-12-19', 1243692649, 768.62157);
  assert.equal(row.source, 'openai');
  assert.equal(row.model, 'OpenAI');
  assert.equal(row.hour_start, '2026-12-19T00:00:00.000Z');
  assert.equal(row.input_tokens, 1243692649);
  assert.equal(row.total_tokens, 1243692649);
  assert.equal(row.total_cost_usd, 768.62157);
  // The official ledger reports a daily total only: no invented split.
  assert.equal(row.output_tokens, 0);
  assert.equal(row.cached_input_tokens, 0);
  assert.equal(row.cache_creation_input_tokens, 0);
});

test('a day without tokens is dropped instead of queued as a ghost row', () => {
  assert.equal(bridge.buildOpenAiSupplementRow('2026-12-19', 0, 0), null);
});
