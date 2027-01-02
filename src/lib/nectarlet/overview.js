"use strict";

const { setImmediate: yieldToRequests } = require("node:timers/promises");
const { fundingFromEvidence } = require("./funding");

// The workbench receives the smallest useful breakdown, never a queue row.
// All views (including drill-down) reduce the same day/source/model entries.
const DAY = 86_400_000;

function validRange(from, to) {
  const valid = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s))
    && new Date(s).toISOString().slice(0, 10) === s;
  return valid(from) && valid(to) && from <= to && Date.parse(to) - Date.parse(from) < 31 * DAY;
}

function count(value) {
  const n = Number(value ?? 0);
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError("Invalid usage count");
  return n;
}

function amount(n) {
  return Number.isFinite(n) && n > 0 ? n : null;
}

function add(a, b) {
  if (b === null) return a;
  const sum = (a ?? 0) + b;
  if (!Number.isFinite(sum)) throw new RangeError("Invalid usage amount");
  return sum;
}

// Labels are evidence, not a conclusion inferred from a zero price. In
// particular a provider's recorded cost is not a payment receipt.
//
// Every funding answer goes through the evidence contract in ./funding: only
// signals that state something the owner could point at are admitted, and the
// absence of evidence (or two clashing claims) stays `unknown`. The real
// producers wired here today are:
//   * pricing configuration: local inference (`local_inference`) and the
//     subscription-covered providers (`subscription`) — both explicit config;
//   * a row's own `is_free` marker;
//   * declared row evidence `funding_evidence: [kind, ...]` for collectors that
//     can substantiate free grants or metered billing from provider data.
// Software names and public price rates are never fed in as evidence.
function fundingEvidenceFor(row, info) {
  const evidence = [];
  if (info.source === "local_inference") evidence.push({ kind: "local_runtime" });
  else if (info.source === "subscription") evidence.push({ kind: "subscription_coverage" });
  if (row.is_free === true) evidence.push({ kind: "free_grant" });
  if (Array.isArray(row.funding_evidence)) {
    for (const kind of row.funding_evidence) evidence.push({ kind });
  }
  return evidence;
}

const CONFIRMED_EVIDENCE_KIND = {
  free: "free_grant",
  subscription: "subscription_coverage",
  api: "metered_billing",
  self: "local_runtime",
};

function confirmedFundingOf(confirmations, source) {
  if (!confirmations) return null;
  const key = String(source || "").toLowerCase();
  const entry = typeof confirmations.get === "function" ? confirmations.get(key) : confirmations[key];
  const funding = typeof entry === "string" ? entry : entry?.funding;
  return typeof funding === "string" && Object.hasOwn(CONFIRMED_EVIDENCE_KIND, funding) ? funding : null;
}

// Returns { funding, basis, origin }. Owner confirmation is explicit evidence
// supplied by the person who pays the bill: it settles the attribution and is
// recorded as the basis. Otherwise the machine evidence contract decides;
// conflicts and missing evidence stay `unknown`.
function fundingFor(row, info, source, confirmations) {
  const confirmed = confirmedFundingOf(confirmations, source);
  if (confirmed) {
    return { funding: confirmed, basis: [CONFIRMED_EVIDENCE_KIND[confirmed]], origin: "user_confirmed" };
  }
  const result = fundingFromEvidence(fundingEvidenceFor(row, info));
  return {
    funding: result.funding,
    basis: Array.isArray(result.basis) ? result.basis : [],
    origin: result.basis?.length ? "evidence" : "none",
  };
}

async function projectUsage({ rows, from, to, dayFor, hourFor, priceInfo, priceRow, reportsCost, displayModel, confirmations = null }) {
  const groups = new Map();
  const models = new Map();
  // Preserve hours for Today and Yesterday. The other presets only need
  // daily groups. One 31-day read serves all five date controls.
  const hourlyFrom = new Date(Date.parse(to) - DAY).toISOString().slice(0, 10);
  let rowNumber = 0;
  let skipped = 0;
  for (const row of rows) {
    if (++rowNumber % 4096 === 0) await yieldToRequests();
    if (!row.hour_start) continue;
    const day = dayFor(row);
    if (!day || day < from || day > to) continue;
    const source = row.source || "unknown";
    const model = row.model || "unknown";
    let byModel = models.get(source);
    if (!byModel) models.set(source, byModel = new Map());
    let match = byModel.get(model);
    if (!match) {
      const info = priceInfo(model, { source });
      // Subscription and local providers have a zero marginal rate in the
      // legacy ledger. A public model rate, when available, is a separate
      // comparison. Never overwrite the ledger's original charge or source.
      const compare = info.source === "local_inference" || info.source === "subscription";
      const rate = compare ? priceInfo(model, {}) : info;
      match = { info, compare, priced: rate.status === "priced",
        reported: reportsCost(source, model), name: displayModel(source, model) };
      byModel.set(model, match);
    }
    // Isolate a single malformed row instead of letting it abort the whole
    // overview with a 503. Unknown/negative counts are neither coerced to zero
    // nor folded into the total: the row is excluded and reported as skipped.
    let tokens, requests, reported, funding, comparable, reference, basis, partial, hour, key, attribution;
    try {
      tokens = count(row.total_tokens);
      requests = count(row.conversation_count);
      reported = match.reported ? amount(Number(row.total_cost_usd)) : null;
      if (!tokens && !requests && reported === null && !Number(row.credits) && !Number(row.cost_cny)) continue;
      attribution = fundingFor(row, match.info, source, confirmations);
      funding = attribution.funding;
      comparable = match.compare ? { ...row, source: "", total_cost_usd: 0 }
        : reported !== null ? { ...row, total_cost_usd: 0 } : row;
      reference = match.priced ? amount(priceRow(comparable)) : null;
      basis = reference === null ? "unpriced" : match.compare ? "comparable" : "model";
      partial = row.cost_is_partial === true;
      hour = day >= hourlyFrom ? hourFor(row) : null;
      key = JSON.stringify([day, hour, source, model, funding, basis, partial]);
    } catch (error) {
      if (error instanceof RangeError) { skipped++; continue; }
      throw error;
    }
    // Validate every field into locals first, then create/commit the bucket
    // atomically, so a malformed row never leaves an empty bucket behind.
    let group = groups.get(key);
    const base = group || { day, hour, source, model: match.name, funding, basis, partial,
      fundingBasis: attribution ? attribution.basis : [], fundingOrigin: attribution ? attribution.origin : "none",
      tokens: 0, billable: 0, input: 0, output: 0, cached: 0, cacheWrite: 0,
      reasoning: 0, requests: 0, requestCountUnknown: false, buckets: 0,
      referenceUsd: null, reportedUsd: null, credits: null, reportedCny: null };
    let delta;
    try {
      delta = {
        billable: count(row.billable_total_tokens),
        input: count(row.input_tokens),
        output: count(row.output_tokens),
        cached: count(row.cached_input_tokens),
        cacheWrite: count(row.cache_creation_input_tokens),
        reasoning: count(row.reasoning_output_tokens),
        reportedCny: amount(Number(row.cost_cny)),
        credits: amount(Number(row.credits)),
      };
      delta.tokens = count(base.tokens + tokens);
      delta.billable = count(base.billable + delta.billable);
      delta.input = count(base.input + delta.input);
      delta.output = count(base.output + delta.output);
      delta.cached = count(base.cached + delta.cached);
      delta.cacheWrite = count(base.cacheWrite + delta.cacheWrite);
      delta.reasoning = count(base.reasoning + delta.reasoning);
      delta.requests = count(base.requests + requests);
      delta.referenceUsd = add(base.referenceUsd, reference);
      delta.reportedUsd = add(base.reportedUsd, reported);
      delta.reportedCny = add(base.reportedCny, delta.reportedCny);
      delta.credits = add(base.credits, delta.credits);
    } catch (error) {
      if (error instanceof RangeError) { skipped++; continue; }
      throw error;
    }
    if (!group) { group = base; groups.set(key, group); }
    group.buckets++;
    group.tokens = delta.tokens;
    group.billable = delta.billable;
    group.input = delta.input;
    group.output = delta.output;
    group.cached = delta.cached;
    group.cacheWrite = delta.cacheWrite;
    group.reasoning = delta.reasoning;
    group.requests = delta.requests;
    group.requestCountUnknown ||= Boolean(row.conversation_count_unknown);
    group.referenceUsd = delta.referenceUsd;
    group.reportedUsd = delta.reportedUsd;
    group.reportedCny = delta.reportedCny;
    group.credits = delta.credits;
  }
  const result = Array.from(groups.values());
  // Non-enumerable so JSON/Array.isArray/slice behavior stays byte-identical,
  // while callers can surface how many malformed rows were isolated.
  Object.defineProperty(result, "skippedRows", { value: skipped, enumerable: false });
  return result;
}

// Nectarlet five independent value dimensions (DECISION.md §三), derived from
// the same committed items so they can be cross-checked without double counting:
//  1. entitlement  — quota/rights (owned by the limits source, not inferred here)
//  2. usage        — actual tokens / requests by funding attribution
//  3. attribution  — free / subscription / api / self / unknown split
//  4. value        — reference equivalent value (public model rate)
//  5. outlay       — provider-reported spend / credits (NOT a payment receipt)
// Free, subscription, API and self-hosted usage all count equally toward usage
// and value; unpriced items stay unpriced instead of being coerced to zero.
function fiveDimensions(items) {
  const usage = { tokens: 0, requests: 0, byFunding: {} };
  const value = { referenceUsd: null, partial: false, unpricedTokens: 0 };
  const outlay = { reportedUsd: null, reportedCny: null, credits: null, isReceipt: false };
  const attribution = { free: 0, subscription: 0, api: 0, self: 0, unknown: 0 };
  const sum = (a, b) => (b === null ? a : (a ?? 0) + b);
  for (const item of items) {
    const tokens = Number(item.tokens) || 0;
    usage.tokens += tokens;
    usage.requests += Number(item.requests) || 0;
    const fund = attribution[item.funding] === undefined ? "unknown" : item.funding;
    attribution[fund] += tokens;
    usage.byFunding[fund] = (usage.byFunding[fund] || 0) + tokens;
    value.referenceUsd = sum(value.referenceUsd, item.referenceUsd);
    if (item.referenceUsd == null) value.unpricedTokens += tokens;
    if (item.partial) value.partial = true;
    outlay.reportedUsd = sum(outlay.reportedUsd, item.reportedUsd);
    outlay.reportedCny = sum(outlay.reportedCny, item.reportedCny);
    outlay.credits = sum(outlay.credits, item.credits);
  }
  return {
    // These dimensions summarize the whole response window [from, to]. When
    // the UI narrows to a sub-range (e.g. "Today"), it must recompute from the
    // filtered items via usage.ts measure(); never reuse these window totals
    // for a narrower selection.
    scope: "response-window",
    entitlement: { source: "limits", included: false },
    usage,
    attribution,
    value,
    outlay,
  };
}

function makeOverview({ from, to, entries, supplements, supplementCosts, excludedSources, revision, skippedRows = 0 }) {
  const items = entries.slice();
  for (const [day, value] of supplements) {
    const tokens = count(value);
    if (!tokens || day < from || day > to) continue;
    // Official usage is a UTC-day difference. It has no local model, input
    // split, conversation count, session id or evidence of payment.
    items.push({ day, source: "codex", model: null, funding: "unknown",
      basis: "official", tokens, billable: tokens, referenceUsd: amount(supplementCosts.get(day)),
      reportedUsd: null, reportedCny: null, credits: null, partial: false });
  }
  items.sort((a, b) => b.day.localeCompare(a.day) || (b.hour ?? -1) - (a.hour ?? -1) || a.source.localeCompare(b.source)
    || String(a.model).localeCompare(String(b.model)) || a.funding.localeCompare(b.funding));
  const skipped = skippedRows || entries.skippedRows || 0;
  return { version: 1, scope: "personal", from, to, revision, excludedSources,
    ...(skipped ? { skippedRows: skipped } : {}), dimensions: fiveDimensions(items), items };
}

module.exports = { validRange, projectUsage, makeOverview, fiveDimensions };
