'use strict';

/**
 * TT-OAI-V2 W02: local Codex provenance model.
 *
 * A local Codex row is only evidence of *tool usage*. It does not, by itself,
 * prove which endpoint, account or billing entity served the tokens:
 *   - `source=codex` is a collector label, not a provider;
 *   - model names are caller-chosen strings and can be relayed by third parties;
 *   - the `custom` model_provider slot is mutable and has pointed at local
 *     proxies and third-party relays over time.
 *
 * This module classifies a session (or a row carrying its session-level
 * evidence) from *verifiable* evidence only:
 *   1. the provider profile that was active for the provider slot
 *      (`base_url` presence/host, `requires_openai_auth`), and
 *   2. whether the session's `creator_account_id` hashes to the official
 *      ledger's `account_alias` (same one-way alias function used by
 *      official-account/whitelist.js).
 *
 * Anything not supported by such evidence is left `unknown`. Historical rows
 * are never guessed in bulk: callers must pass a per-row/per-session result.
 */

const { aliasFor } = require('./whitelist');

const PROVENANCE_SCHEMA_VERSION = 'official-account-provenance/v1';

const PROVENANCE_CLASSES = Object.freeze({
  FIRST_PARTY_BOUND: 'first_party_openai_bound',
  FIRST_PARTY_UNBOUND: 'first_party_openai_unbound',
  THIRD_PARTY: 'third_party_provider',
  LOCAL_PROXY_UNVERIFIED: 'localhost_proxy_unverified',
  OTHER_ACCOUNT: 'other_chatgpt_account',
  UNKNOWN: 'unknown'
});

const ENDPOINT_KINDS = Object.freeze({
  OFFICIAL_DEFAULT: 'official_default',
  OFFICIAL_OPENAI_HOST: 'official_openai_host',
  THIRD_PARTY_HOST: 'third_party_host',
  LOOPBACK_UNVERIFIED: 'loopback_unverified',
  UNKNOWN: 'unknown'
});

const ACCOUNT_BINDINGS = Object.freeze({
  MATCHED: 'matched',
  MISMATCH: 'mismatch',
  MISSING: 'missing',
  NOT_CHECKABLE: 'not_checkable'
});

const OFFICIAL_HOST_SUFFIXES = Object.freeze(['openai.com', 'chatgpt.com']);

function parseHost(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  try {
    const url = new URL(value);
    if (!url.hostname) return null;
    return url.hostname.toLowerCase();
  } catch (_) {
    return null;
  }
}

function isLoopbackHost(host) {
  if (!host) return false;
  const h = String(host).toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '[::1]') return true;
  if (h === '0.0.0.0' || h === '::' || h === '[::]') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  return false;
}

function isOfficialOpenAiHost(host) {
  if (!host) return false;
  return OFFICIAL_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

/** Same derivation as whitelist.extractIdentity(): sha256('account\\0' + id).slice(0, 12). */
function accountAliasFor(accountId) {
  return aliasFor('account', accountId, 12);
}

/**
 * Resolve endpoint evidence for a provider slot from a captured config profile.
 *
 * configSnapshot: { providers: { [slot]: { name?, base_url?, requires_openai_auth?, wire_api? } } }
 * Only the routing fields above are inspected; credentials must never be passed here.
 */
function resolveEndpointEvidence({ modelProvider, configSnapshot } = {}) {
  if (typeof modelProvider !== 'string' || modelProvider.trim() === '') {
    return { kind: ENDPOINT_KINDS.UNKNOWN, host: null, reason: 'model_provider_missing', config_ref: null };
  }
  const providers = configSnapshot && typeof configSnapshot === 'object' ? configSnapshot.providers : null;
  const profile = providers && typeof providers === 'object' ? providers[modelProvider] : null;
  if (!profile || typeof profile !== 'object') {
    return { kind: ENDPOINT_KINDS.UNKNOWN, host: null, reason: 'provider_profile_missing', config_ref: null };
  }

  const rawBaseUrl = typeof profile.base_url === 'string' ? profile.base_url.trim() : '';
  if (rawBaseUrl !== '') {
    const host = parseHost(rawBaseUrl);
    if (!host) {
      return { kind: ENDPOINT_KINDS.UNKNOWN, host: null, reason: 'base_url_unparseable', config_ref: null };
    }
    if (isLoopbackHost(host)) {
      return { kind: ENDPOINT_KINDS.LOOPBACK_UNVERIFIED, host, reason: 'base_url_loopback_proxy', config_ref: null };
    }
    if (isOfficialOpenAiHost(host)) {
      if (profile.requires_openai_auth !== true) {
        // api.openai.com without ChatGPT OAuth is API-key billing, which the
        // ChatGPT account usage ledger does not cover.
        return { kind: ENDPOINT_KINDS.UNKNOWN, host, reason: 'official_host_without_openai_auth_api_key_billing', config_ref: null };
      }
      return { kind: ENDPOINT_KINDS.OFFICIAL_OPENAI_HOST, host, reason: 'base_url_official_host', config_ref: null };
    }
    return { kind: ENDPOINT_KINDS.THIRD_PARTY_HOST, host, reason: 'base_url_third_party_host', config_ref: null };
  }

  if (profile.requires_openai_auth === true) {
    return {
      kind: ENDPOINT_KINDS.OFFICIAL_DEFAULT,
      host: null,
      reason: 'no_base_url_requires_openai_auth',
      config_ref: null
    };
  }
  return { kind: ENDPOINT_KINDS.UNKNOWN, host: null, reason: 'no_base_url_without_openai_auth', config_ref: null };
}

/**
 * Bind a session's creator_account_id to the official ledger's account alias.
 * `officialAccountAlias` must come from an official snapshot's identity.account_alias.
 */
function resolveAccountBinding({ creatorAccountId, officialAccountAlias } = {}) {
  if (typeof officialAccountAlias !== 'string' || officialAccountAlias.length === 0) {
    return { binding: ACCOUNT_BINDINGS.NOT_CHECKABLE, alias: null, reason: 'official_account_alias_missing' };
  }
  if (typeof creatorAccountId !== 'string' || creatorAccountId.trim() === '') {
    return { binding: ACCOUNT_BINDINGS.MISSING, alias: null, reason: 'session_creator_account_missing' };
  }
  const alias = accountAliasFor(creatorAccountId);
  if (alias === officialAccountAlias) {
    return { binding: ACCOUNT_BINDINGS.MATCHED, alias, reason: 'alias_matches_official_account_alias' };
  }
  return { binding: ACCOUNT_BINDINGS.MISMATCH, alias, reason: 'alias_differs_from_official_account_alias' };
}

/**
 * Classify one session's provenance.
 * Returns a frozen-style plain object (callers persist it as immutable evidence).
 */
function classifySessionProvenance({ session, endpointEvidence, officialAccountAlias } = {}) {
  const s = session && typeof session === 'object' ? session : {};
  const endpoint = endpointEvidence || resolveEndpointEvidence({ modelProvider: s.model_provider, configSnapshot: null });
  const binding = resolveAccountBinding({
    creatorAccountId: s.creator_account_id,
    officialAccountAlias
  });

  const evidence = [
    `endpoint:${endpoint.kind}:${endpoint.reason}`,
    `account:${binding.binding}:${binding.reason}`
  ];

  let provenanceClass;
  if (binding.binding === ACCOUNT_BINDINGS.MISMATCH) {
    provenanceClass = PROVENANCE_CLASSES.OTHER_ACCOUNT;
  } else if (endpoint.kind === ENDPOINT_KINDS.THIRD_PARTY_HOST) {
    provenanceClass = PROVENANCE_CLASSES.THIRD_PARTY;
  } else if (endpoint.kind === ENDPOINT_KINDS.LOOPBACK_UNVERIFIED) {
    provenanceClass = PROVENANCE_CLASSES.LOCAL_PROXY_UNVERIFIED;
  } else if (endpoint.kind === ENDPOINT_KINDS.OFFICIAL_DEFAULT || endpoint.kind === ENDPOINT_KINDS.OFFICIAL_OPENAI_HOST) {
    provenanceClass = binding.binding === ACCOUNT_BINDINGS.MATCHED
      ? PROVENANCE_CLASSES.FIRST_PARTY_BOUND
      : PROVENANCE_CLASSES.FIRST_PARTY_UNBOUND;
  } else {
    provenanceClass = PROVENANCE_CLASSES.UNKNOWN;
  }

  return {
    schema_version: PROVENANCE_SCHEMA_VERSION,
    provenance_class: provenanceClass,
    account_binding: binding.binding,
    endpoint_kind: endpoint.kind,
    endpoint_host: endpoint.host || null,
    model_provider: typeof s.model_provider === 'string' ? s.model_provider : null,
    evidence
  };
}

/**
 * Build a provider profile map from a parsed config.toml description.
 * Accepts a plain object: { providers: { [slot]: {...} } } and strips any
 * field outside the routing allowlist so credentials can never be retained.
 */
function sanitizeProviderProfile(raw) {
  const out = { providers: {} };
  const providers = raw && typeof raw === 'object' && raw.providers && typeof raw.providers === 'object'
    ? raw.providers
    : {};
  for (const slot of Object.keys(providers)) {
    const p = providers[slot];
    if (!p || typeof p !== 'object') continue;
    out.providers[slot] = {
      name: typeof p.name === 'string' ? p.name : null,
      base_url: typeof p.base_url === 'string' ? p.base_url : null,
      requires_openai_auth: typeof p.requires_openai_auth === 'boolean' ? p.requires_openai_auth : null,
      wire_api: typeof p.wire_api === 'string' ? p.wire_api : null
    };
  }
  return out;
}

module.exports = {
  PROVENANCE_SCHEMA_VERSION,
  PROVENANCE_CLASSES,
  ENDPOINT_KINDS,
  ACCOUNT_BINDINGS,
  accountAliasFor,
  parseHost,
  isLoopbackHost,
  isOfficialOpenAiHost,
  resolveEndpointEvidence,
  resolveAccountBinding,
  classifySessionProvenance,
  sanitizeProviderProfile
};