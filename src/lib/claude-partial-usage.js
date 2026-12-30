"use strict";

// Native Claude usage snapshots can report output before the input side.
// Track only unsettled, already-counted native snapshots, using hashes of
// the existing dedup identity and the same 100k identity retention window.
const { createHash } = require("node:crypto");
const CAP = 100_000;
const PARTIAL_COUNT = Symbol("bounded native partial count");
const FIELDS = ["input_tokens", "cached_input_tokens", "cache_creation_input_tokens",
  "output_tokens", "reasoning_output_tokens", "total_tokens"];
const identityHash = (text) => createHash("sha256").update(String(text)).digest("hex");
const outputCount = (totals) => totals.output_tokens + totals.reasoning_output_tokens;
function hasUnverifiedInput(totals) {
  return totals.input_tokens === 0 && totals.cached_input_tokens === 0 && totals.cache_creation_input_tokens === 0;
}
// New request-only identities are hashed and namespaced, not raw request IDs.
// The ordinary message-identity contract is unchanged for historical reads.
function nativeClaudeRequestKeys(obj) {
  if (typeof obj?.requestId !== "string" || !obj.requestId.trim()) return null;
  const hash = identityHash(obj.requestId);
  return { requestKey: `crq-${hash}`, requestOnlyKey: `crqo-${hash}` };
}
function nativeClaudeIdentity(obj, keys, seen, enabled) {
  if (!enabled) return { keys, alreadySeen: keys.some(key => seen?.has(key)) };
  const request = nativeClaudeRequestKeys(obj);
  const messageIdentity = keys.length ? identityHash(keys.at(-1)) : null;
  if (!request) return { keys, messageIdentity, alreadySeen: keys.some(key => seen?.has(key)) };
  const { requestKey, requestOnlyKey } = request;
  const alreadySeen = keys.some(key => seen?.has(key)) ||
    seen?.has(messageIdentity ? requestOnlyKey : requestKey);
  return { keys, messageIdentity, requestKey, requestOnlyKey, alreadySeen,
    rememberKeys: [...keys, requestKey, ...(!messageIdentity ? [requestOnlyKey] : [])] };
}

const receiptIndexes = new WeakMap();
function indexFor(partials) {
  let index = receiptIndexes.get(partials);
  if (!index) {
    index = new Map();
    for (const [identity, receipt] of Object.entries(partials)) {
      for (const key of [receipt.requestKey, receipt.messageIdentity].filter(Boolean)) {
        if (index.has(key) && index.get(key) !== identity) index.set(key, null);
        else index.set(key, identity);
      }
    }
    receiptIndexes.set(partials, index);
  }
  return index;
}
function nativeUsagePlan({ totals, keys, alreadySeen, partials, allowPartial, model, bucketStart,
  projectKey = null, messageIdentity = null, requestKey = null, requestOnlyKey = null }) {
  const incomplete = hasUnverifiedInput(totals);
  const message = messageIdentity || (keys.length ? identityHash(keys.at(-1)) : null);
  const request = keys.length > 1 ? identityHash(keys[0]) : null;
  let identity = message || (requestOnlyKey ? identityHash(requestOnlyKey) : null);
  let prior = identity ? partials?.[identity] : null;
  if (!prior && partials && (requestKey || message)) {
    const index = indexFor(partials);
    const matches = [...new Set([requestKey, message].filter(Boolean)
      .filter(key => index.has(key)).map(key => index.get(key)))];
    // Conflicting explicit identities cannot establish one native request.
    if (matches.length > 1 || matches.includes(null)) return null;
    if (matches.length) {
      identity = matches[0];
      prior = partials[identity];
    }
  }
  if (prior) {
    // A request-only snapshot may later acquire a message id; a conflicting
    // explicit message/request or known-model disagreement is not a final snapshot.
    if ((prior.request && request && prior.request !== request) ||
        (prior.requestKey && requestKey && prior.requestKey !== requestKey) ||
        (prior.messageIdentity && message && prior.messageIdentity !== message) ||
        (prior.model !== model && prior.model !== "unknown" && model !== "unknown") ||
        (incomplete && outputCount(totals) < outputCount(prior.totals))) return null;
    const resolvedModel = model === "unknown" ? prior.model : model;
    const delta = Object.fromEntries(FIELDS.map((field) => [field, totals[field] - prior.totals[field]]));
    return { identity, request: prior.request || request, requestKey: prior.requestKey || requestKey,
      messageIdentity: prior.messageIdentity || message, prior, incomplete, totals, delta,
      model: resolvedModel, bucketStart: prior.bucketStart, projectKey: prior.projectKey || projectKey || null };
  }
  if (alreadySeen || (incomplete && !allowPartial)) return null;
  // Without either stable native identity, a partial may be a copy or a later
  // full snapshot. Keep its measured observation, never book it as unique usage.
  if (incomplete && !identity) return { unattributed: true, totals, bucketStart };
  return { identity, request, requestKey, messageIdentity: message, prior: null, incomplete, totals,
    delta: { ...totals }, model, bucketStart, projectKey };
}
function applyNativeUsagePlan(plan, partials, partialOutputBuckets) {
  if (plan.unattributed) {
    const old = partialOutputBuckets[plan.bucketStart] || { requests: 0, output_tokens: 0 };
    partialOutputBuckets[plan.bucketStart] = { ...old,
      unattributed_requests: (old.unattributed_requests || 0) + 1,
      unattributed_output_tokens: (old.unattributed_output_tokens || 0) + outputCount(plan.totals),
    };
    return;
  }
  if (plan.prior) {
    const old = partialOutputBuckets[plan.bucketStart];
    if (!old || old.requests < 1 || old.output_tokens < outputCount(plan.prior.totals)) {
      throw new Error("Claude partial observation receipt is missing");
    }
    const requests = old.requests - 1;
    const output_tokens = old.output_tokens - outputCount(plan.prior.totals);
    if (requests === 0 && !old.unattributed_requests) delete partialOutputBuckets[plan.bucketStart];
    else partialOutputBuckets[plan.bucketStart] = { ...old, requests, output_tokens };
  }
  if (plan.incomplete) {
    const old = partialOutputBuckets[plan.bucketStart] || { requests: 0, output_tokens: 0 };
    partialOutputBuckets[plan.bucketStart] = {
      ...old, requests: old.requests + 1, output_tokens: old.output_tokens + outputCount(plan.totals),
    };
    if (plan.identity) {
      if (partials[PARTIAL_COUNT] === undefined) partials[PARTIAL_COUNT] = Object.keys(partials).length;
      if (plan.prior || partials[PARTIAL_COUNT] < CAP) {
        if (!plan.prior) partials[PARTIAL_COUNT]++;
        const index = indexFor(partials);
        for (const key of [plan.requestKey, plan.messageIdentity].filter(Boolean)) {
          if (index.has(key) && index.get(key) !== plan.identity) index.set(key, null);
          else index.set(key, plan.identity);
        }
        partials[plan.identity] = {
          request: plan.request, requestKey: plan.requestKey, messageIdentity: plan.messageIdentity,
          model: plan.model, bucketStart: plan.bucketStart, projectKey: plan.projectKey,
          totals: Object.fromEntries(FIELDS.map((field) => [field, plan.totals[field]])),
        };
      }
      // Beyond the existing identity capacity the observed output still counts
      // but a later input cannot be proven to be a safe delta; do not guess.
    }
  } else if (plan.prior) {
    if (partials[PARTIAL_COUNT] !== undefined) partials[PARTIAL_COUNT]--;
    const index = indexFor(partials);
    for (const key of [plan.prior.requestKey, plan.prior.messageIdentity].filter(Boolean)) {
      if (index.get(key) === plan.identity) index.delete(key);
    }
    delete partials[plan.identity];
  }
}
function retainNativePartials(partials, retainedHashes) {
  // The legacy dedup store retains bare message ids plus combined keys. The
  // receipt store adds no independent unbounded identity window.
  if (!Object.keys(partials).length) return {};
  const retained = new Set(retainedHashes.map(identityHash));
  return Object.fromEntries(Object.entries(partials).filter(([key]) => retained.has(key)));
}
function canReplaceNativeContribution(bucket, prior) {
  return Boolean(bucket?.totals && FIELDS.every((field) =>
    Number(bucket.totals[field] || 0) >= Number(prior.totals[field] || 0)));
}
module.exports = { nativeClaudeIdentity, nativeUsagePlan, applyNativeUsagePlan, retainNativePartials, canReplaceNativeContribution, hasUnverifiedInput };
