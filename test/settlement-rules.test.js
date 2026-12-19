'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-settlement-rules-'));
process.env.TOKENTRACKER_SETTLEMENT_RULES_PATH = path.join(tmpDir, 'settlement-rules.json');

const rules = require('../src/lib/official-account/settlement-rules');

test('auto mode is the default: no rules means no rule', () => {
  assert.deepEqual(rules.listRules('ws-A'), []);
  assert.equal(rules.resolveRule([], '2026-12-18'), null);
});

test('rules persist per workspace and resolve by effective date', () => {
  rules.saveRule('ws-A', { model: 'gpt-6.3-astra', from: '2026-01-01' });
  rules.saveRule('ws-A', { model: 'gpt-6.2-astra', from: '2026-12-18' });
  rules.saveRule('ws-B', { model: 'gpt-6.2-astra', from: '2026-12-01' });

  assert.equal(rules.listRules('ws-A').length, 2);
  assert.equal(rules.listRules('ws-B').length, 1, 'workspace isolation');

  assert.equal(rules.resolveRule(rules.listRules('ws-A'), '2026-12-17').model, 'gpt-6.3-astra');
  assert.equal(rules.resolveRule(rules.listRules('ws-A'), '2026-12-18').model, 'gpt-6.2-astra');
  assert.equal(rules.resolveRule(rules.listRules('ws-A'), '2026-12-31').model, 'gpt-6.2-astra');
  assert.equal(rules.resolveRule(rules.listRules('ws-A'), '2025-12-31'), null);

  // Persisted on disk, not just in memory.
  const state = JSON.parse(fs.readFileSync(process.env.TOKENTRACKER_SETTLEMENT_RULES_PATH, 'utf8'));
  assert.equal(state.workspaces['ws-A'].rules.length, 2);
});

test('saving the same effective date replaces instead of overlapping', () => {
  rules.saveRule('ws-C', { model: 'gpt-6.3-astra', from: '2026-12-18', cache_rate: 0.9 });
  rules.saveRule('ws-C', { model: 'gpt-6.2-astra', from: '2026-12-18', cache_rate: 0.95 });
  const list = rules.listRules('ws-C');
  assert.equal(list.length, 1);
  assert.equal(list[0].model, 'gpt-6.2-astra');
  assert.equal(list[0].cache_rate, 0.95);
});

test('ratios and tier are validated; ratios stay optional', () => {
  assert.equal(rules.saveRule('ws-D', { model: '', from: '2026-12-18' }).ok, false);
  assert.equal(rules.saveRule('ws-D', { model: 'x', from: '18-12-2026' }).ok, false);
  assert.equal(rules.saveRule('ws-D', { model: 'x', from: '2026-12-18', cache_rate: 1.2 }).ok, false);
  assert.equal(rules.saveRule('ws-D', { model: 'x', from: '2026-12-18', output_share: -0.1 }).ok, false);
  assert.equal(rules.saveRule('ws-D', { model: 'x', from: '2026-12-18', service_tier: 'turbo' }).ok, false);

  const ok = rules.saveRule('ws-D', { model: 'gpt-6.2-astra', from: '2026-12-18' });
  assert.equal(ok.ok, true);
  assert.equal(ok.rule.cache_rate, null);
  assert.equal(ok.rule.output_share, null);
  assert.equal(ok.rule.service_tier, 'auto');
});

test('delete one rule and reset the whole workspace back to auto', () => {
  const first = rules.saveRule('ws-E', { model: 'gpt-6.3-astra', from: '2026-01-01' }).rule;
  rules.saveRule('ws-E', { model: 'gpt-6.2-astra', from: '2026-12-18' });
  const afterDelete = rules.deleteRule('ws-E', first.id).rules;
  assert.equal(afterDelete.length, 1);
  assert.equal(afterDelete[0].from, '2026-12-18');

  const afterReset = rules.resetRules('ws-E').rules;
  assert.deepEqual(afterReset, []);
  assert.equal(rules.resolveRule(rules.listRules('ws-E'), '2026-12-18'), null);
});
