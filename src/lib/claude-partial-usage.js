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
function nativeUsagePlan({ totals, keys, alreadySeen, partials, allowPartial, model, bucketStart, projectKey = null }) {
  const incomplete = hasUnverifiedInput(totals);
  const identity = keys.length ? identityHash(keys.at(-1)) : null;
  const request = keys.length > 1 ? identityHash(keys[0]) : null;
  const prior = identity ? partials?.[identity] : null;
  if (prior) {
    // Match exactly the known native identity. A different explicit request,
    // model, or regressing incomplete output is not a valid final snapshot.
    if ((prior.request && request && prior.request !== request) || prior.model !== model ||
        (incomplete && outputCount(totals) < outputCount(prior.totals))) return null;
    const delta = Object.fromEntries(FIELDS.map((field) => [field, totals[field] - prior.totals[field]]));
    return { identity, request: prior.request || request, prior, incomplete, totals, delta,
      model, bucketStart: prior.bucketStart, projectKey: prior.projectKey || null };
  }
  if (alreadySeen || (incomplete && !allowPartial)) return null;
  return { identity, request, prior: null, incomplete, totals, delta: { ...totals },
    model, bucketStart, projectKey };
}
function applyNativeUsagePlan(plan, partials, partialOutputBuckets) {
  if (plan.prior) {
    const old = partialOutputBuckets[plan.bucketStart];
    if (!old || old.requests < 1 || old.output_tokens < outputCount(plan.prior.totals)) {
      throw new Error("Claude partial observation receipt is missing");
    }
    const requests = old.requests - 1;
    const output_tokens = old.output_tokens - outputCount(plan.prior.totals);
    if (requests === 0) delete partialOutputBuckets[plan.bucketStart];
    else partialOutputBuckets[plan.bucketStart] = { requests, output_tokens };
  }
  if (plan.incomplete) {
    const old = partialOutputBuckets[plan.bucketStart] || { requests: 0, output_tokens: 0 };
    partialOutputBuckets[plan.bucketStart] = {
      requests: old.requests + 1, output_tokens: old.output_tokens + outputCount(plan.totals),
    };
    if (plan.identity) {
      if (partials[PARTIAL_COUNT] === undefined) partials[PARTIAL_COUNT] = Object.keys(partials).length;
      if (plan.prior || partials[PARTIAL_COUNT] < CAP) {
        if (!plan.prior) partials[PARTIAL_COUNT]++;
        partials[plan.identity] = {
          request: plan.request, model: plan.model, bucketStart: plan.bucketStart,
          projectKey: plan.projectKey, totals: Object.fromEntries(FIELDS.map((field) => [field, plan.totals[field]])),
        };
      }
      // Beyond the existing identity capacity the observed output still counts
      // but a later input cannot be proven to be a safe delta; do not guess.
    }
  } else if (plan.prior) {
    if (partials[PARTIAL_COUNT] !== undefined) partials[PARTIAL_COUNT]--;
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
module.exports = { nativeUsagePlan, applyNativeUsagePlan, retainNativePartials, canReplaceNativeContribution, hasUnverifiedInput };
