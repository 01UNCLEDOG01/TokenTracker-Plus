'use strict';

/**
 * TT-OAI-V4 W08: explicit official workspace binding.
 *
 * Product decision (总控 2026-12-19): one machine follows one official
 * workspace ledger. Until now the supplement followed
 * `active_workspace_scope_key`, which the auto-sync rewrites every time the
 * Codex client happens to be signed into a different workspace. That made the
 * home total drift with the *active* pointer, not with the ledger the owner
 * meant to track.
 *
 * A binding is an explicit, persisted user intent:
 *
 *   { workspace_scope_key, account_alias, workspace_alias,
 *     backend_origin_hash, plan_type, identity_stability, bound_at, source }
 *
 * Identification rules:
 *   - `workspace_scope_key` is the primary key. It is derived per local
 *     installation, so a binding never leaks across machines.
 *   - `account_alias` / `workspace_alias` / `backend_origin_hash` are stored as
 *     an integrity fingerprint: if the same scope key later resolves to a
 *     different account/workspace/backend, the binding is reported as
 *     `identity_mismatch` instead of silently following the new identity.
 *   - `plan_type` is INFORMATIONAL ONLY. It is never used to pick or match a
 *     ledger, so "team" vs "plus" can never decide which ledger is tracked.
 *   - nothing here is keyed on a device name, host name or machine id.
 *
 * The module is pure: no fs, no clock reads unless the caller passes one.
 */

const BINDING_SCHEMA_VERSION = 'official-account-binding/v1';
const BINDING_MATCHER = 'workspace_scope_key+account_alias+workspace_alias+backend_origin_hash';
const BINDING_SOURCES = Object.freeze(['cli', 'api', 'migration']);
const SAFE_SCOPE_KEY_RE = /^[A-Za-z0-9_-]{1,128}$/;
const UNSAFE_KEYS = Object.freeze(['__proto__', 'constructor', 'prototype']);
const MAX_ALIAS_LENGTH = 128;

const BINDING_STATUS = Object.freeze({
  NOT_CONFIGURED: 'not_configured',
  BOUND: 'bound',
  LEDGER_MISSING: 'ledger_missing',
  IDENTITY_MISMATCH: 'identity_mismatch'
});

function isSafeScopeKey(value) {
  return typeof value === 'string'
    && SAFE_SCOPE_KEY_RE.test(value)
    && !UNSAFE_KEYS.includes(value);
}

function normalizeAlias(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_ALIAS_LENGTH) return null;
  return trimmed;
}

function normalizeIsoOrNull(value) {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Parse a persisted binding. Returns `null` for anything that is not a usable
 * binding, so a corrupt record can never select a ledger.
 */
function normalizeBinding(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.schema_version && raw.schema_version !== BINDING_SCHEMA_VERSION) return null;
  const scopeKey = raw.workspace_scope_key;
  if (!isSafeScopeKey(scopeKey)) return null;
  const source = BINDING_SOURCES.includes(raw.source) ? raw.source : 'migration';
  return {
    schema_version: BINDING_SCHEMA_VERSION,
    matcher: BINDING_MATCHER,
    workspace_scope_key: scopeKey,
    account_alias: normalizeAlias(raw.account_alias),
    workspace_alias: normalizeAlias(raw.workspace_alias),
    backend_origin_hash: normalizeAlias(raw.backend_origin_hash),
    // Informational only — never part of matching.
    plan_type: normalizeAlias(raw.plan_type),
    identity_stability: normalizeAlias(raw.identity_stability),
    bound_at: normalizeIsoOrNull(raw.bound_at),
    source
  };
}

function identityOfView(view) {
  const snapshot = view && view.snapshot ? view.snapshot : (view || {});
  const identity = snapshot && snapshot.identity ? snapshot.identity : {};
  return {
    workspace_scope_key: view && (view.workspaceScopeKey || view.workspace_scope_key)
      ? (view.workspaceScopeKey || view.workspace_scope_key)
      : (identity.workspace_scope_key || null),
    account_alias: normalizeAlias(identity.account_alias),
    workspace_alias: normalizeAlias(identity.workspace_alias),
    backend_origin_hash: normalizeAlias(identity.backend_origin_hash),
    plan_type: normalizeAlias(snapshot.plan_type),
    identity_stability: normalizeAlias(identity.identity_stability)
  };
}

/**
 * Build a binding from a live ledger view. Returns `null` when the view has no
 * usable workspace scope key.
 */
function buildBinding(view, { source = 'api', boundAt = null } = {}) {
  const identity = identityOfView(view);
  if (!isSafeScopeKey(identity.workspace_scope_key)) return null;
  return normalizeBinding({
    schema_version: BINDING_SCHEMA_VERSION,
    workspace_scope_key: identity.workspace_scope_key,
    account_alias: identity.account_alias,
    workspace_alias: identity.workspace_alias,
    backend_origin_hash: identity.backend_origin_hash,
    plan_type: identity.plan_type,
    identity_stability: identity.identity_stability,
    bound_at: boundAt || new Date().toISOString(),
    source
  });
}

/**
 * Resolve a binding against the ledgers currently on disk.
 *
 * @param {object|null} binding  persisted binding (already normalized)
 * @param {Array} workspaces     ledger views ({ workspaceScopeKey, snapshot })
 * @returns {{status: string, view: object|null, workspace_scope_key: string|null,
 *            plan_type: string|null, notes: string[]}}
 */
function evaluateBinding(binding, workspaces) {
  const notes = [];
  if (!binding) {
    return {
      status: BINDING_STATUS.NOT_CONFIGURED,
      view: null,
      workspace_scope_key: null,
      plan_type: null,
      notes
    };
  }
  const list = Array.isArray(workspaces) ? workspaces : [];
  const view = list.find((entry) => identityOfView(entry).workspace_scope_key === binding.workspace_scope_key) || null;
  if (!view) {
    return {
      status: BINDING_STATUS.LEDGER_MISSING,
      view: null,
      workspace_scope_key: binding.workspace_scope_key,
      plan_type: binding.plan_type,
      notes: ['bound_workspace_ledger_not_present']
    };
  }
  const identity = identityOfView(view);
  let mismatch = false;
  const compare = (persisted, observed, label) => {
    if (!persisted || !observed) return;
    if (persisted !== observed) {
      mismatch = true;
      notes.push(`${label}_changed`);
    }
  };
  compare(binding.account_alias, identity.account_alias, 'bound_account_alias');
  compare(binding.workspace_alias, identity.workspace_alias, 'bound_workspace_alias');
  compare(binding.backend_origin_hash, identity.backend_origin_hash, 'bound_backend_origin');
  if (mismatch) {
    return {
      status: BINDING_STATUS.IDENTITY_MISMATCH,
      view: null,
      workspace_scope_key: binding.workspace_scope_key,
      plan_type: identity.plan_type,
      notes
    };
  }
  return {
    status: BINDING_STATUS.BOUND,
    view,
    workspace_scope_key: binding.workspace_scope_key,
    plan_type: identity.plan_type,
    notes
  };
}

/**
 * Public summary of a binding evaluation. Contains no aliases: the dashboard
 * only needs to say whether the tracked ledger is resolved.
 */
function bindingSummary(evaluation, binding) {
  const resolved = evaluation && evaluation.status === BINDING_STATUS.BOUND;
  return {
    schema_version: BINDING_SCHEMA_VERSION,
    status: evaluation ? evaluation.status : BINDING_STATUS.NOT_CONFIGURED,
    matcher: BINDING_MATCHER,
    bound_workspace_scope_key: binding ? binding.workspace_scope_key : null,
    bound_plan_type: binding ? binding.plan_type : null,
    bound_at: binding ? binding.bound_at : null,
    binding_source: binding ? binding.source : null,
    identity_stability: binding ? binding.identity_stability : null,
    resolved: resolved,
    // The ledger that feeds the supplement and the home total. `null` means
    // "no supplement": it is never silently replaced by the active workspace.
    effective_workspace_scope_key: resolved ? evaluation.workspace_scope_key : null,
    notes: evaluation ? [...evaluation.notes] : []
  };
}

module.exports = {
  BINDING_SCHEMA_VERSION,
  BINDING_MATCHER,
  BINDING_SOURCES,
  BINDING_STATUS,
  isSafeScopeKey,
  normalizeBinding,
  identityOfView,
  buildBinding,
  evaluateBinding,
  bindingSummary
};
