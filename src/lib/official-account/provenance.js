'use strict';

const crypto = require('node:crypto');

const PROVENANCE_SCHEMA_VERSION = 'official-account-provenance/v2';

const PROVENANCE_CLASSES = Object.freeze({
  FIRST_PARTY_BOUND: 'first_party_openai_bound',
  FIRST_PARTY_UNBOUND: 'first_party_openai_unbound',
  THIRD_PARTY: 'third_party_provider',
  LOCAL_PROXY: 'localhost_proxy_unverified',
  LOCAL_PROXY_UNVERIFIED: 'localhost_proxy_unverified',
  OTHER_ACCOUNT: 'other_chatgpt_account',
  UNKNOWN: 'unknown',
});

const PROVENANCE_TO_COMPONENT = Object.freeze({
  [PROVENANCE_CLASSES.FIRST_PARTY_BOUND]: 'local_codex_first_party_bound',
  [PROVENANCE_CLASSES.FIRST_PARTY_UNBOUND]: 'local_codex_first_party_unbound',
  [PROVENANCE_CLASSES.THIRD_PARTY]: 'local_codex_third_party',
  [PROVENANCE_CLASSES.LOCAL_PROXY]: 'local_codex_proxy_unverified',
  [PROVENANCE_CLASSES.OTHER_ACCOUNT]: 'local_codex_other_account',
  [PROVENANCE_CLASSES.UNKNOWN]: 'local_codex_unknown',
});

const ENDPOINT_KINDS = Object.freeze({
  OFFICIAL_DEFAULT: 'official_default',
  OFFICIAL_OPENAI_HOST: 'official_openai_host',
  THIRD_PARTY_HOST: 'third_party_host',
  LOOPBACK_UNVERIFIED: 'loopback_unverified',
  UNKNOWN: 'unknown',
});

const ACCOUNT_BINDINGS = Object.freeze({
  MATCHED: 'matched',
  MISMATCH: 'mismatched',
  MISMATCHED: 'mismatched',
  MISSING: 'missing',
  NOT_CHECKABLE: 'not_checkable',
});

const BILLING_ENTITIES = Object.freeze({
  OPENAI_OFFICIAL_ACCOUNT: 'openai_official_account',
  OTHER_CHATGPT_ACCOUNT: 'other_chatgpt_account',
  THIRD_PARTY_PROVIDER: 'third_party_provider',
  LOCAL_PROXY_UNVERIFIED: 'local_proxy_unverified',
  UNKNOWN: 'unknown',
});

const OFFICIAL_OPENAI_HOSTS = new Set([
  'api.openai.com',
  'chatgpt.com',
  'www.chatgpt.com',
  'platform.openai.com',
]);

function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.filter((key) => value[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonicalStringify(value[key])}`).join(',')}}`;
}

function accountAliasFor(accountId) {
  if (typeof accountId !== 'string' || accountId.trim() === '') return null;
  return crypto.createHash('sha256').update(`account\0${accountId}`, 'utf8').digest('hex').slice(0, 12);
}

function hostAliasFor(host) {
  if (typeof host !== 'string' || host === '') return null;
  return crypto.createHash('sha256').update(`host\0${host}`, 'utf8').digest('hex').slice(0, 12);
}

function ipv4FromHextets(high, low) {
  const value = ((high & 0xffff) * 0x10000) + (low & 0xffff);
  const a = (value >>> 24) & 0xff;
  const b = (value >>> 16) & 0xff;
  const c = (value >>> 8) & 0xff;
  const d = value & 0xff;
  return `${a}.${b}.${c}.${d}`;
}

function expandIpv6(value) {
  const halves = value.split('::');
  if (halves.length > 2) return null;
  const parsePart = (part) => (part === '' ? [] : part.split(':').filter((piece) => piece !== ''));
  const left = parsePart(halves[0]);
  const right = halves.length === 2 ? parsePart(halves[1]) : [];
  const leftNums = [];
  for (const piece of left) {
    if (!/^[0-9a-f]{1,4}$/.test(piece)) return null;
    leftNums.push(parseInt(piece, 16));
  }
  const rightNums = [];
  for (const piece of right) {
    if (!/^[0-9a-f]{1,4}$/.test(piece)) return null;
    rightNums.push(parseInt(piece, 16));
  }
  const missing = 8 - (leftNums.length + rightNums.length);
  if (halves.length === 1) {
    if (leftNums.length !== 8) return null;
    return leftNums;
  }
  if (missing < 1) return null;
  return [...leftNums, ...new Array(missing).fill(0), ...rightNums];
}

function normalizeHost(rawHost) {
  if (typeof rawHost !== 'string') return '';
  let host = rawHost.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  const zoneIndex = host.indexOf('%');
  if (zoneIndex >= 0 && host.includes(':')) host = host.slice(0, zoneIndex);
  host = host.replace(/\.$/, '');

  let ipv4 = null;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    ipv4 = host;
  } else if (host.includes(':')) {
    const dotted = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host);
    if (dotted) {
      const prefix = dotted[1].endsWith('::') ? dotted[1] : dotted[1];
      const octets = dotted[2].split('.').map((n) => Number(n));
      if (octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
        const high = ((octets[0] << 8) | octets[1]).toString(16);
        const low = ((octets[2] << 8) | octets[3]).toString(16);
        const rewritten = `${prefix}${high}:${low}`;
        const expanded = expandIpv6(rewritten);
        if (expanded && expanded.slice(0, 5).every((piece) => piece === 0) && expanded[5] === 0xffff) {
          ipv4 = ipv4FromHextets(expanded[6], expanded[7]);
        } else if (expanded && expanded.slice(0, 7).every((piece) => piece === 0) && expanded[7] === 1) {
          return '::1';
        } else {
          return rewritten;
        }
      }
    }
    const expanded = expandIpv6(host);
    if (expanded) {
      if (expanded.slice(0, 5).every((piece) => piece === 0) && expanded[5] === 0xffff) {
        ipv4 = ipv4FromHextets(expanded[6], expanded[7]);
      } else if (expanded.every((piece) => piece === 0)) {
        return '::';
      } else if (expanded.slice(0, 7).every((piece) => piece === 0) && expanded[7] === 1) {
        return '::1';
      } else if (expanded.slice(0, 5).every((piece) => piece === 0) && expanded[5] === 0 && expanded[6] === 0) {
        // ::0.0.x.y is unspecified / loopback-compatible; keep canonical text
        return valueToCanonicalIpv6(expanded);
      }
      if (!ipv4) return valueToCanonicalIpv6(expanded);
    }
  }

  if (ipv4) {
    const octets = ipv4.split('.').map((n) => Number(n));
    if (octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      return octets.join('.');
    }
  }
  return host;
}

function valueToCanonicalIpv6(groups) {
  // Compact a zero run for stable aliasing; loopback/mapped forms are
  // normalized before this helper is reached.
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < groups.length; i += 1) {
    if (groups[i] !== 0) continue;
    let j = i;
    while (j < groups.length && groups[j] === 0) j += 1;
    if (j - i > bestLen) { bestStart = i; bestLen = j - i; }
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (bestLen < 2) return hex.join(':');
  return `${hex.slice(0, bestStart).join(':')}::${hex.slice(bestStart + bestLen).join(':')}`;
}

function parseHost(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return normalizeHost(url.hostname) || null;
  } catch (_) {
    return null;
  }
}

function isLoopbackHost(host) {
  const normalized = normalizeHost(host);
  if (!normalized) return false;
  if (normalized === 'localhost' || normalized.endsWith('.localhost')) return true;
  if (normalized === '::1' || normalized === '::' || normalized === '0.0.0.0') return true;
  if (/^127\./.test(normalized)) return true;
  return false;
}

function isOfficialOpenAiHost(host) {
  const normalized = normalizeHost(host);
  return OFFICIAL_OPENAI_HOSTS.has(normalized);
}

function classifyProviderProfile(profile) {
  if (!profile || typeof profile !== 'object') return null;
  if (typeof profile.endpoint_kind === 'string') {
    return {
      endpoint_kind: profile.endpoint_kind,
      endpoint_host_alias: typeof profile.endpoint_host_alias === 'string' ? profile.endpoint_host_alias : null,
      endpoint_reason: typeof profile.endpoint_reason === 'string' ? profile.endpoint_reason : 'supplied_descriptor',
      requires_openai_auth: profile.requires_openai_auth === true ? true : (profile.requires_openai_auth === false ? false : null),
      has_base_url: profile.has_base_url === true,
    };
  }
  const hasBaseUrl = typeof profile.base_url === 'string' && profile.base_url.trim() !== '';
  const requiresAuth = profile.requires_openai_auth === true ? true : (profile.requires_openai_auth === false ? false : null);
  let endpointKind = ENDPOINT_KINDS.UNKNOWN;
  let hostAlias = null;
  let reason = 'profile_missing_base_url_and_auth_flag';
  let host = null;
  if (hasBaseUrl) {
    host = parseHost(profile.base_url);
    if (!host) {
      endpointKind = ENDPOINT_KINDS.UNKNOWN;
      reason = 'base_url_unparseable';
    } else if (isLoopbackHost(host)) {
      endpointKind = ENDPOINT_KINDS.LOOPBACK_UNVERIFIED;
      reason = 'loopback_proxy_upstream_unverified';
      hostAlias = hostAliasFor(host);
    } else if (isOfficialOpenAiHost(host)) {
      if (requiresAuth !== true) {
        endpointKind = ENDPOINT_KINDS.UNKNOWN;
        reason = 'official_host_without_openai_auth_api_key_billing';
      } else {
        endpointKind = ENDPOINT_KINDS.OFFICIAL_OPENAI_HOST;
        reason = 'official_openai_host_with_chatgpt_auth';
      }
      hostAlias = hostAliasFor(host);
    } else {
      endpointKind = ENDPOINT_KINDS.THIRD_PARTY_HOST;
      reason = 'non_openai_host';
      hostAlias = hostAliasFor(host);
    }
  } else if (requiresAuth === true) {
    endpointKind = ENDPOINT_KINDS.OFFICIAL_DEFAULT;
    reason = 'default_endpoint_with_chatgpt_auth';
  }
  return {
    endpoint_kind: endpointKind,
    endpoint_host_alias: hostAlias,
    endpoint_reason: reason,
    requires_openai_auth: requiresAuth,
    has_base_url: hasBaseUrl,
  };
}

function resolveEndpointEvidence({ modelProvider, configSnapshot } = {}) {
  const providers = configSnapshot && typeof configSnapshot === 'object' && configSnapshot.providers && typeof configSnapshot.providers === 'object'
    ? configSnapshot.providers
    : {};
  const slot = typeof modelProvider === 'string' ? modelProvider : null;
  if (!slot) return { kind: ENDPOINT_KINDS.UNKNOWN, host: null, host_alias: null, reason: 'model_provider_missing' };
  const profile = providers[slot];
  if (!profile || typeof profile !== 'object') {
    return { kind: ENDPOINT_KINDS.UNKNOWN, host: null, host_alias: null, reason: 'provider_profile_missing' };
  }
  if (typeof profile.endpoint_kind === 'string') {
    return {
      kind: profile.endpoint_kind,
      host: null,
      host_alias: typeof profile.endpoint_host_alias === 'string' ? profile.endpoint_host_alias : null,
      reason: typeof profile.endpoint_reason === 'string' ? profile.endpoint_reason : 'supplied_descriptor',
    };
  }
  const rawBaseUrl = typeof profile.base_url === 'string' && profile.base_url.trim() !== '' ? profile.base_url : null;
  const requiresAuth = profile.requires_openai_auth === true ? true : (profile.requires_openai_auth === false ? false : null);
  if (!rawBaseUrl && requiresAuth === true) {
    return { kind: ENDPOINT_KINDS.OFFICIAL_DEFAULT, host: null, host_alias: null, reason: 'default_endpoint_with_chatgpt_auth' };
  }
  if (!rawBaseUrl) {
    return { kind: ENDPOINT_KINDS.UNKNOWN, host: null, host_alias: null, reason: 'profile_missing_base_url_and_auth_flag' };
  }
  const host = parseHost(rawBaseUrl);
  if (!host) return { kind: ENDPOINT_KINDS.UNKNOWN, host: null, host_alias: null, reason: 'base_url_unparseable' };
  const alias = hostAliasFor(host);
  if (isLoopbackHost(host)) {
    return { kind: ENDPOINT_KINDS.LOOPBACK_UNVERIFIED, host, host_alias: alias, reason: 'loopback_proxy_upstream_unverified' };
  }
  if (isOfficialOpenAiHost(host)) {
    if (requiresAuth !== true) {
      return { kind: ENDPOINT_KINDS.UNKNOWN, host, host_alias: alias, reason: 'official_host_without_openai_auth_api_key_billing' };
    }
    return { kind: ENDPOINT_KINDS.OFFICIAL_OPENAI_HOST, host, host_alias: alias, reason: 'official_openai_host_with_chatgpt_auth' };
  }
  return { kind: ENDPOINT_KINDS.THIRD_PARTY_HOST, host, host_alias: alias, reason: 'non_openai_host' };
}

function describeProviderProfile(profile) {
  const descriptor = classifyProviderProfile(profile);
  if (!descriptor) return null;
  // Deliberately contains no raw base_url: URL userinfo, query parameters and
  // path segments must not travel into diagnostics or persistent evidence.
  return {
    endpoint_kind: descriptor.endpoint_kind,
    endpoint_host_alias: descriptor.endpoint_host_alias,
    endpoint_reason: descriptor.endpoint_reason,
    requires_openai_auth: descriptor.requires_openai_auth,
    has_base_url: descriptor.has_base_url,
  };
}

function sanitizeProviderProfile(profile) {
  if (profile && typeof profile === 'object' && profile.providers && typeof profile.providers === 'object') {
    return sanitizeConfigSnapshot(profile);
  }
  return describeProviderProfile(profile);
}

function sanitizeConfigSnapshot(configSnapshot) {
  if (!configSnapshot || typeof configSnapshot !== 'object' || !configSnapshot.providers || typeof configSnapshot.providers !== 'object') {
    return null;
  }
  const providers = {};
  for (const [slot, rawProfile] of Object.entries(configSnapshot.providers)) {
    if (!rawProfile || typeof rawProfile !== 'object') continue;
    const descriptor = describeProviderProfile(rawProfile);
    if (descriptor) providers[slot] = descriptor;
  }
  return { providers };
}

function resolveAccountBinding(creatorAccountIdOrOptions, officialAccountAliasArg) {
  let creatorAccountId = creatorAccountIdOrOptions;
  let officialAccountAlias = officialAccountAliasArg;
  if (creatorAccountIdOrOptions && typeof creatorAccountIdOrOptions === 'object') {
    creatorAccountId = creatorAccountIdOrOptions.creatorAccountId;
    officialAccountAlias = creatorAccountIdOrOptions.officialAccountAlias;
  }
  const alias = accountAliasFor(creatorAccountId);
  if (!alias) return { binding: ACCOUNT_BINDINGS.MISSING, alias: null, reason: 'creator_account_missing_or_invalid' };
  if (typeof officialAccountAlias !== 'string' || !officialAccountAlias.trim()) {
    return { binding: ACCOUNT_BINDINGS.NOT_CHECKABLE, alias, reason: 'official_alias_missing' };
  }
  if (alias === officialAccountAlias.trim()) {
    return { binding: ACCOUNT_BINDINGS.MATCHED, alias, reason: 'account_alias_hash_match' };
  }
  return { binding: ACCOUNT_BINDINGS.MISMATCHED, alias, reason: 'account_alias_hash_mismatch' };
}

function classifySessionProvenance(options = {}) {
  const session = options.session && typeof options.session === 'object' ? options.session : null;
  const modelProvider = session ? session.model_provider : options.modelProvider;
  const creatorAccountId = session ? session.creator_account_id : options.creatorAccountId;
  const officialAccountAlias = options.officialAccountAlias;
  let endpoint;
  if (options.endpointEvidence && typeof options.endpointEvidence === 'object') {
    const supplied = options.endpointEvidence;
    const suppliedHost = typeof supplied.host === 'string' ? normalizeHost(supplied.host) : null;
    endpoint = {
      kind: supplied.kind && Object.values(ENDPOINT_KINDS).includes(supplied.kind) ? supplied.kind : ENDPOINT_KINDS.UNKNOWN,
      host: suppliedHost,
      host_alias: supplied.host_alias || (suppliedHost ? hostAliasFor(suppliedHost) : null),
      reason: supplied.reason || 'supplied_endpoint_evidence',
    };
  } else {
    endpoint = resolveEndpointEvidence({ modelProvider, configSnapshot: options.configSnapshot });
  }
  const binding = resolveAccountBinding({ creatorAccountId, officialAccountAlias });
  const endpointKind = endpoint.kind;
  const accountBinding = binding.binding;

  let provenanceClass = PROVENANCE_CLASSES.UNKNOWN;
  // Endpoint evidence takes precedence: a third-party or loopback endpoint is
  // not billed by the official ChatGPT account even when the creator account
  // id happens to match or differ.
  if (endpointKind === ENDPOINT_KINDS.THIRD_PARTY_HOST) {
    provenanceClass = PROVENANCE_CLASSES.THIRD_PARTY;
  } else if (endpointKind === ENDPOINT_KINDS.LOOPBACK_UNVERIFIED) {
    provenanceClass = PROVENANCE_CLASSES.LOCAL_PROXY;
  } else if (endpointKind === ENDPOINT_KINDS.OFFICIAL_DEFAULT || endpointKind === ENDPOINT_KINDS.OFFICIAL_OPENAI_HOST) {
    if (accountBinding === ACCOUNT_BINDINGS.MISMATCHED) provenanceClass = PROVENANCE_CLASSES.OTHER_ACCOUNT;
    else if (accountBinding === ACCOUNT_BINDINGS.MATCHED) provenanceClass = PROVENANCE_CLASSES.FIRST_PARTY_BOUND;
    else provenanceClass = PROVENANCE_CLASSES.FIRST_PARTY_UNBOUND;
  }

  let billingEntity = BILLING_ENTITIES.UNKNOWN;
  if (provenanceClass === PROVENANCE_CLASSES.THIRD_PARTY) billingEntity = BILLING_ENTITIES.THIRD_PARTY_PROVIDER;
  else if (provenanceClass === PROVENANCE_CLASSES.LOCAL_PROXY) billingEntity = BILLING_ENTITIES.LOCAL_PROXY_UNVERIFIED;
  else if (provenanceClass === PROVENANCE_CLASSES.OTHER_ACCOUNT) billingEntity = BILLING_ENTITIES.OTHER_CHATGPT_ACCOUNT;
  else if (provenanceClass === PROVENANCE_CLASSES.FIRST_PARTY_BOUND || provenanceClass === PROVENANCE_CLASSES.FIRST_PARTY_UNBOUND) {
    billingEntity = BILLING_ENTITIES.OPENAI_OFFICIAL_ACCOUNT;
  }

  return {
    provenance_class: provenanceClass,
    account_binding: accountBinding,
    account_alias: binding.alias,
    endpoint_kind: endpointKind,
    endpoint_host_alias: endpoint.host_alias || null,
    billing_entity: billingEntity,
    endpoint_reason: endpoint.reason,
    account_reason: binding.reason,
  };
}

function componentForProvenanceClass(provenanceClass) {
  return PROVENANCE_TO_COMPONENT[provenanceClass] || PROVENANCE_TO_COMPONENT[PROVENANCE_CLASSES.UNKNOWN];
}

module.exports = {
  PROVENANCE_SCHEMA_VERSION,
  PROVENANCE_CLASSES,
  PROVENANCE_TO_COMPONENT,
  ENDPOINT_KINDS,
  ACCOUNT_BINDINGS,
  BILLING_ENTITIES,
  accountAliasFor,
  hostAliasFor,
  normalizeHost,
  parseHost,
  isLoopbackHost,
  isOfficialOpenAiHost,
  classifyProviderProfile,
  describeProviderProfile,
  resolveEndpointEvidence,
  sanitizeProviderProfile,
  sanitizeConfigSnapshot,
  resolveAccountBinding,
  classifySessionProvenance,
  componentForProvenanceClass,
  canonicalStringify,
};