'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  PROVENANCE_CLASSES,
  ENDPOINT_KINDS,
  ACCOUNT_BINDINGS,
  accountAliasFor,
  resolveEndpointEvidence,
  resolveAccountBinding,
  classifySessionProvenance,
  sanitizeProviderProfile
} = require('../src/lib/official-account/provenance');
const { extractIdentity } = require('../src/lib/official-account/whitelist');

test('accountAliasFor matches the official ledger alias derivation', () => {
  const id = 'acct_synthetic_v2_alpha';
  const identity = extractIdentity({
    requiresOpenaiAuth: true,
    account: { type: 'chatgpt', planType: 'plus' },
    workspaceRouting: { chatgptAccountId: id, backendOrigin: 'https://chatgpt.com/backend-api' }
  });
  assert.equal(accountAliasFor(id), identity.accountAlias);
});

test('resolveEndpointEvidence classifies routing evidence only', () => {
  const profile = {
    providers: {
      custom: { name: 'OpenAI', requires_openai_auth: true, wire_api: 'responses' },
      relay: { base_url: 'https://openrouter.ai/api/v1', requires_openai_auth: true },
      agentrouter: { base_url: 'https://agentrouter.org/v1', requires_openai_auth: true },
      localproxy: { base_url: 'http://127.0.0.1:3425/v1', requires_openai_auth: true },
      direct: { base_url: 'https://api.openai.com/v1', requires_openai_auth: true }
    }
  };

  assert.equal(
    resolveEndpointEvidence({ modelProvider: 'custom', configSnapshot: profile }).kind,
    ENDPOINT_KINDS.OFFICIAL_DEFAULT
  );
  assert.equal(
    resolveEndpointEvidence({ modelProvider: 'relay', configSnapshot: profile }).kind,
    ENDPOINT_KINDS.THIRD_PARTY_HOST
  );
  assert.equal(
    resolveEndpointEvidence({ modelProvider: 'agentrouter', configSnapshot: profile }).kind,
    ENDPOINT_KINDS.THIRD_PARTY_HOST
  );
  assert.equal(
    resolveEndpointEvidence({ modelProvider: 'localproxy', configSnapshot: profile }).kind,
    ENDPOINT_KINDS.LOOPBACK_UNVERIFIED
  );
  assert.equal(
    resolveEndpointEvidence({ modelProvider: 'direct', configSnapshot: profile }).kind,
    ENDPOINT_KINDS.OFFICIAL_OPENAI_HOST
  );
  assert.equal(
    resolveEndpointEvidence({ modelProvider: 'missing', configSnapshot: profile }).kind,
    ENDPOINT_KINDS.UNKNOWN
  );
  assert.equal(
    resolveEndpointEvidence({ modelProvider: 'custom', configSnapshot: null }).kind,
    ENDPOINT_KINDS.UNKNOWN
  );
});

test('resolveAccountBinding compares hashed aliases without exposing raw ids', () => {
  const raw = 'acct_synthetic_v2_beta';
  const officialAlias = accountAliasFor(raw);
  const matched = resolveAccountBinding({ creatorAccountId: raw, officialAccountAlias: officialAlias });
  assert.equal(matched.binding, ACCOUNT_BINDINGS.MATCHED);
  assert.equal(matched.alias, officialAlias);

  const mismatch = resolveAccountBinding({ creatorAccountId: 'acct_synthetic_v2_other', officialAccountAlias: officialAlias });
  assert.equal(mismatch.binding, ACCOUNT_BINDINGS.MISMATCH);

  const missing = resolveAccountBinding({ creatorAccountId: null, officialAccountAlias: officialAlias });
  assert.equal(missing.binding, ACCOUNT_BINDINGS.MISSING);

  const notCheckable = resolveAccountBinding({ creatorAccountId: raw, officialAccountAlias: null });
  assert.equal(notCheckable.binding, ACCOUNT_BINDINGS.NOT_CHECKABLE);
});

test('classifySessionProvenance never promotes a model name to provider evidence', () => {
  const officialId = 'acct_synthetic_v2_gamma';
  const officialAlias = accountAliasFor(officialId);
  const officialProfile = sanitizeProviderProfile({
    providers: { custom: { name: 'OpenAI', requires_openai_auth: true, wire_api: 'responses' } }
  });

  // Matched account + official endpoint => bound first-party.
  const bound = classifySessionProvenance({
    session: { model_provider: 'custom', creator_account_id: officialId },
    endpointEvidence: resolveEndpointEvidence({ modelProvider: 'custom', configSnapshot: officialProfile }),
    officialAccountAlias: officialAlias
  });
  assert.equal(bound.provenance_class, PROVENANCE_CLASSES.FIRST_PARTY_BOUND);

  // Same endpoint but no account evidence => unbound first-party, not "bound".
  const unbound = classifySessionProvenance({
    session: { model_provider: 'custom', creator_account_id: null },
    endpointEvidence: resolveEndpointEvidence({ modelProvider: 'custom', configSnapshot: officialProfile }),
    officialAccountAlias: officialAlias
  });
  assert.equal(unbound.provenance_class, PROVENANCE_CLASSES.FIRST_PARTY_UNBOUND);

  // gpt-* model names on a third-party endpoint are still third-party.
  const thirdParty = classifySessionProvenance({
    session: { model_provider: 'custom', creator_account_id: officialId, model: 'gpt-6.3-astra' },
    endpointEvidence: resolveEndpointEvidence({
      modelProvider: 'custom',
      configSnapshot: { providers: { custom: { base_url: 'https://openrouter.ai/api/v1' } } }
    }),
    officialAccountAlias: officialAlias
  });
  assert.equal(thirdParty.provenance_class, PROVENANCE_CLASSES.THIRD_PARTY);

  // A different ChatGPT account is never fused even through an official endpoint.
  const otherAccount = classifySessionProvenance({
    session: { model_provider: 'custom', creator_account_id: 'acct_synthetic_v2_other' },
    endpointEvidence: resolveEndpointEvidence({ modelProvider: 'custom', configSnapshot: officialProfile }),
    officialAccountAlias: officialAlias
  });
  assert.equal(otherAccount.provenance_class, PROVENANCE_CLASSES.OTHER_ACCOUNT);

  // Loopback proxy stays unverified regardless of account match.
  const proxy = classifySessionProvenance({
    session: { model_provider: 'custom', creator_account_id: officialId },
    endpointEvidence: resolveEndpointEvidence({
      modelProvider: 'custom',
      configSnapshot: { providers: { custom: { base_url: 'http://127.0.0.1:3425/v1' } } }
    }),
    officialAccountAlias: officialAlias
  });
  assert.equal(proxy.provenance_class, PROVENANCE_CLASSES.LOCAL_PROXY_UNVERIFIED);

  // No endpoint profile at all => unknown, even with an account match.
  const unknown = classifySessionProvenance({
    session: { model_provider: 'custom', creator_account_id: officialId },
    endpointEvidence: resolveEndpointEvidence({ modelProvider: 'custom', configSnapshot: null }),
    officialAccountAlias: officialAlias
  });
  assert.equal(unknown.provenance_class, PROVENANCE_CLASSES.UNKNOWN);
});

test('sanitizeProviderProfile strips credentials and raw base_url, keeping only routing descriptors', () => {
  const cleaned = sanitizeProviderProfile({
    providers: {
      custom: {
        name: 'OpenAI',
        base_url: 'https://user:pass@openrouter.ai/api/v1?token=secret#frag',
        requires_openai_auth: true,
        wire_api: 'responses',
        api_key: 'sk-must-not-be-kept',
        experimental_bearer_token: 'secret-token'
      }
    }
  });
  assert.deepEqual(Object.keys(cleaned.providers.custom).sort(), [
    'endpoint_host_alias',
    'endpoint_kind',
    'endpoint_reason',
    'has_base_url',
    'requires_openai_auth'
  ]);
  assert.equal(cleaned.providers.custom.endpoint_kind, 'third_party_host');
  const serialized = JSON.stringify(cleaned);
  assert.equal(serialized.includes('sk-must-not-be-kept'), false);
  assert.equal(serialized.includes('secret-token'), false);
  assert.equal(serialized.includes('"base_url":'), false);
  assert.equal(serialized.includes('openrouter.ai'), false);
  assert.equal(serialized.includes('user:pass'), false);
  assert.equal(serialized.includes('https://'), false);
});

test('W07 provenance: IPv6 IPv4-mapped loopback addresses classify as loopback', () => {
  const { isLoopbackHost, parseHost, normalizeHost } = require('../src/lib/official-account/provenance');
  for (const url of [
    'http://[::ffff:127.0.0.1]:3425/v1',
    'http://[::ffff:7f00:1]:3425/v1',
    'http://[::1]:3425/v1',
    'http://[0:0:0:0:0:0:0:1]:3425/v1',
    'http://localhost:3425/v1'
  ]) {
    const host = parseHost(url);
    assert.equal(isLoopbackHost(host), true, url);
    const ev = resolveEndpointEvidence({
      modelProvider: 'custom',
      configSnapshot: { providers: { custom: { base_url: url } } }
    });
    assert.equal(ev.kind, ENDPOINT_KINDS.LOOPBACK_UNVERIFIED, url);
  }
  assert.equal(normalizeHost('[::ffff:7f00:1]'), '127.0.0.1');
  assert.equal(normalizeHost('[::ffff:127.0.0.1]'), '127.0.0.1');
  assert.equal(isLoopbackHost('::ffff:0:7f00:1'), false);
});