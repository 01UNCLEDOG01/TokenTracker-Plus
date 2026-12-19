'use strict';

/**
 * TT-OAI-V4 W12: user-chosen settlement model for the official supplement.
 *
 * The official ledger reports token totals but not which model produced them,
 * so "how much is this worth" is a user-facing choice:
 *
 *   - auto (default): derive one blended $/token from local Codex evidence
 *     (see supplement-cost.js). No configuration required.
 *   - explicit model: the user names the model that the supplement should be
 *     priced as, from `from` onwards. Prices always come from the pricing
 *     engine (curated official rates or LiteLLM), never from this file.
 *
 * Rules are workspace-scoped and effective-dated, never overlapping: one rule
 * per (workspace, from). They only change the *money* attributed to the
 * supplement; tokens, dedupe, the official ledger and the local ledger are
 * untouched.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const SCHEMA_VERSION = 'official-account-settlement/v1';
const SERVICE_TIERS = ['auto', 'standard', 'priority'];
const DEFAULT_DIR = path.join(os.homedir(), '.tokentracker', 'official-account');
const FILE_NAME = 'settlement-rules.json';

function filePath() {
  return process.env.TOKENTRACKER_SETTLEMENT_RULES_PATH
    || path.join(DEFAULT_DIR, FILE_NAME);
}

function emptyState() {
  return { schema_version: SCHEMA_VERSION, workspaces: {} };
}

function readState(fsImpl = fs) {
  const file = filePath();
  try {
    const raw = fsImpl.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return emptyState();
    if (parsed.schema_version !== SCHEMA_VERSION) return emptyState();
    if (!parsed.workspaces || typeof parsed.workspaces !== 'object') return emptyState();
    return parsed;
  } catch (_e) {
    return emptyState();
  }
}

function writeState(state, fsImpl = fs) {
  const file = filePath();
  fsImpl.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fsImpl.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  fsImpl.renameSync(tmp, file);
}

function isDay(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function isRatio(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function normalizeRule(input = {}) {
  const rule = {
    id: typeof input.id === 'string' && input.id.trim() ? input.id.trim() : null,
    model: typeof input.model === 'string' ? input.model.trim() : '',
    from: typeof input.from === 'string' ? input.from.trim() : '',
    cache_rate: input.cache_rate === null || input.cache_rate === undefined ? null : Number(input.cache_rate),
    output_share: input.output_share === null || input.output_share === undefined ? null : Number(input.output_share),
    service_tier: typeof input.service_tier === 'string' ? input.service_tier.trim().toLowerCase() : 'auto',
    note: typeof input.note === 'string' ? input.note.slice(0, 200) : '',
  };
  return rule;
}

function validateRule(rule) {
  const errors = [];
  if (!rule.model) errors.push('model_required');
  if (!isDay(rule.from)) errors.push('from_invalid');
  if (rule.cache_rate !== null && !isRatio(rule.cache_rate)) errors.push('cache_rate_invalid');
  if (rule.output_share !== null && !isRatio(rule.output_share)) errors.push('output_share_invalid');
  if (!SERVICE_TIERS.includes(rule.service_tier)) errors.push('service_tier_invalid');
  return errors;
}

function listRules(scopeKey, fsImpl = fs) {
  const state = readState(fsImpl);
  const ws = state.workspaces[scopeKey];
  if (!ws || !Array.isArray(ws.rules)) return [];
  return ws.rules
    .map(normalizeRule)
    .filter((rule) => rule.from)
    .sort((a, b) => (a.from < b.from ? 1 : a.from > b.from ? -1 : 0));
}

/**
 * Insert or update a rule. `from` is the rule's identity: saving the same date
 * replaces the previous rule for that date, so history can be corrected without
 * ever creating an ambiguous, overlapping rule set.
 */
function saveRule(scopeKey, input, { now = new Date(), fsImpl = fs } = {}) {
  const rule = normalizeRule(input);
  const errors = validateRule(rule);
  if (errors.length) return { ok: false, errors };
  if (!rule.id) {
    rule.id = `r-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }
  const state = readState(fsImpl);
  const ws = state.workspaces[scopeKey] || { rules: [] };
  const rules = Array.isArray(ws.rules) ? ws.rules.filter((r) => normalizeRule(r).from !== rule.from) : [];
  rules.push(rule);
  rules.sort((a, b) => (a.from < b.from ? 1 : a.from > b.from ? -1 : 0));
  state.workspaces[scopeKey] = { rules, updated_at: now.toISOString() };
  writeState(state, fsImpl);
  return { ok: true, rule, rules };
}

function deleteRule(scopeKey, id, { now = new Date(), fsImpl = fs } = {}) {
  const state = readState(fsImpl);
  const ws = state.workspaces[scopeKey];
  if (!ws || !Array.isArray(ws.rules)) return { ok: true, rules: [] };
  const rules = ws.rules.map(normalizeRule).filter((rule) => rule.id !== id);
  state.workspaces[scopeKey] = { rules, updated_at: now.toISOString() };
  writeState(state, fsImpl);
  return { ok: true, rules };
}

/** Back to automatic estimation: drop every explicit rule for the workspace. */
function resetRules(scopeKey, { now = new Date(), fsImpl = fs } = {}) {
  const state = readState(fsImpl);
  state.workspaces[scopeKey] = { rules: [], updated_at: now.toISOString() };
  writeState(state, fsImpl);
  return { ok: true, rules: [] };
}

/** Latest rule whose `from` is on or before `day`; null means automatic. */
function resolveRule(rules, day) {
  if (!Array.isArray(rules) || !isDay(day)) return null;
  let winner = null;
  for (const rule of rules) {
    const r = normalizeRule(rule);
    if (!isDay(r.from) || r.from > day) continue;
    if (!winner || r.from > winner.from) winner = r;
  }
  return winner;
}

module.exports = {
  SCHEMA_VERSION,
  SERVICE_TIERS,
  filePath,
  readState,
  writeState,
  listRules,
  saveRule,
  deleteRule,
  resetRules,
  resolveRule,
  validateRule,
  normalizeRule,
  isDay,
  isRatio,
};
