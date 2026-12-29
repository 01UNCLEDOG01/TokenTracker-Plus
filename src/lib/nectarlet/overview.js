"use strict";

const { setImmediate: yieldToRequests } = require("node:timers/promises");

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
function fundingFor(row, info) {
  if (info.source === "local_inference") return "self";
  if (info.source === "subscription") return "subscription";
  return row.is_free === true ? "free" : "unknown";
}

async function projectUsage({ rows, from, to, dayFor, hourFor, priceInfo, priceRow, reportsCost, displayModel }) {
  const groups = new Map();
  const models = new Map();
  // Preserve hours for Today and Yesterday. The other presets only need
  // daily groups. One 31-day read serves all five date controls.
  const hourlyFrom = new Date(Date.parse(to) - DAY).toISOString().slice(0, 10);
  let rowNumber = 0;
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
    const tokens = count(row.total_tokens);
    const requests = count(row.conversation_count);
    const reported = match.reported ? amount(Number(row.total_cost_usd)) : null;
    if (!tokens && !requests && reported === null && !Number(row.credits) && !Number(row.cost_cny)) continue;
    const funding = fundingFor(row, match.info);
    const comparable = match.compare ? { ...row, source: "", total_cost_usd: 0 }
      : reported !== null ? { ...row, total_cost_usd: 0 } : row;
    const reference = match.priced ? amount(priceRow(comparable)) : null;
    const basis = reference === null ? "unpriced" : match.compare ? "comparable" : "model";
    const partial = row.cost_is_partial === true;
    const hour = day >= hourlyFrom ? hourFor(row) : null;
    const key = JSON.stringify([day, hour, source, model, funding, basis, partial]);
    let group = groups.get(key);
    if (!group) {
      group = { day, hour, source, model: match.name, funding, basis, partial,
        tokens: 0, billable: 0, input: 0, output: 0, cached: 0, cacheWrite: 0,
        reasoning: 0, requests: 0, requestCountUnknown: false, buckets: 0,
        referenceUsd: null, reportedUsd: null, credits: null, reportedCny: null };
      groups.set(key, group);
    }
    group.buckets++;
    group.tokens = count(group.tokens + tokens);
    group.billable = count(group.billable + count(row.billable_total_tokens));
    group.input = count(group.input + count(row.input_tokens));
    group.output = count(group.output + count(row.output_tokens));
    group.cached = count(group.cached + count(row.cached_input_tokens));
    group.cacheWrite = count(group.cacheWrite + count(row.cache_creation_input_tokens));
    group.reasoning = count(group.reasoning + count(row.reasoning_output_tokens));
    group.requests = count(group.requests + requests);
    group.requestCountUnknown ||= Boolean(row.conversation_count_unknown);
    group.referenceUsd = add(group.referenceUsd, reference);
    group.reportedUsd = add(group.reportedUsd, reported);
    group.reportedCny = add(group.reportedCny, amount(Number(row.cost_cny)));
    group.credits = add(group.credits, amount(Number(row.credits)));
  }
  return Array.from(groups.values());
}

function makeOverview({ from, to, entries, supplements, supplementCosts, excludedSources, revision }) {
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
  return { version: 1, scope: "personal", from, to, revision, excludedSources, items };
}

module.exports = { validRange, projectUsage, makeOverview };
