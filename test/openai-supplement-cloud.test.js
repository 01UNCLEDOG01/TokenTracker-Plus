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
  // P0 2027-01-02: the official ledger states a daily total only. The row must
  // not claim that total is ordinary input (or that cache/output are measured
  // zeros); it carries the total and marks the split unknown.
  assert.equal(row.total_tokens, 1243692649);
  assert.equal(row.billable_total_tokens, 1243692649);
  assert.equal(row.input_tokens, 0);
  assert.equal(row.token_split_unknown, true);
  assert.equal(row.total_cost_usd, 768.62157);
  assert.equal(row.output_tokens, 0);
  assert.equal(row.cached_input_tokens, 0);
  assert.equal(row.cache_creation_input_tokens, 0);
});

test('a drifting blended rate does not re-emit every day on every sync', () => {
  // 2026-12-24 in the live queue: 82 copies of the same day differed only in
  // the 4th–6th decimal of the blended rate. Rounding to $0.001/M makes the
  // digest stable while a real rate revision still re-emits.
  const scope = {
    days: new Map([['2026-12-24', 2174607048n]]),
    officialDays: new Map([['2026-12-24', 2174607048n]]),
    overlapDays: new Map(),
    observed_scope_hash: 'cfbe4dbca6a2e64c',
    observed_at: '2026-12-25T00:47:28.796Z',
  };
  const costPlan = (rate) => ({
    available: true,
    by_day: new Map([['2026-12-24', {
      usd: 2174607048 * rate / 1e6, rate_per_million_usd: rate, method: 'same_day_local_blend',
    }]]),
  });
  const [a] = bridge.buildOpenAiSupplementRows({ supplementScope: scope, costPlan: costPlan(0.625763) });
  const [b] = bridge.buildOpenAiSupplementRows({ supplementScope: scope, costPlan: costPlan(0.625792) });
  const [c] = bridge.buildOpenAiSupplementRows({ supplementScope: scope, costPlan: costPlan(0.625709) });
  assert.deepEqual(a, b);
  assert.deepEqual(b, c);
  assert.equal(a.official_rate_usd_per_million, 0.626);
  const [d] = bridge.buildOpenAiSupplementRows({ supplementScope: scope, costPlan: costPlan(0.66) });
  assert.equal(d.official_rate_usd_per_million, 0.66);
  assert.notEqual(a.total_cost_usd, d.total_cost_usd, 'a material rate revision still re-prices the day');
});

test('a day without tokens is dropped instead of queued as a ghost row', () => {
  assert.equal(bridge.buildOpenAiSupplementRow('2026-12-19', 0, 0), null);
});
