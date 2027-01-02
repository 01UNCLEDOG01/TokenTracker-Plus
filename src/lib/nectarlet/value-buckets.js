"use strict";

// Nectarlet value by funding — the split DECISION.md §4 asks for, expressed on
// the funding vocabulary the shared core already uses (`overview.js`
// fiveDimensions: free / subscription / api / self / unknown).
//
// Why this module exists at all: the ledger row carries source, model,
// cost_usd and cost_source. Nothing in it says whether that spend was covered by
// a subscription, drawn from a free allowance, billed per token, or run on the
// owner's own hardware. The evidence lives in the pricing match
// (`pricing/index.js`: `local_inference` → self, `subscription` → subscription,
// `row.is_free` → free), so funding is an input here, never something this
// module invents.
//
// The two axes stay apart on purpose:
//   * `reference` — what the same tokens would cost at the public model rate;
//     this is what makes 免费额度 and 订阅 coverage visibly valuable;
//   * `outlay`    — what the provider actually reported charging. A provider's
//     recorded cost is NOT a payment receipt (DECISION §4 keeps 实际付款凭据
//     separate), so `is_receipt` is always false here.
//
// Non-negotiables carried from the same section:
//   * an unpriced row keeps `referenceUsd: null` — it contributes no value and is
//     never coerced to zero or to "free" ("未定价不计作免费");
//   * an unrecognized funding lands in `unknown`, which is a first-class bucket,
//     not a rounding error;
//   * buckets do not borrow from each other — no netting a subscription against
//     an API bill.

const FUNDINGS = Object.freeze(["free", "subscription", "api", "self", "unknown"]);

const FUNDING_LABELS = Object.freeze({
  free: "免费额度已用等效价值",
  subscription: "订阅覆盖价值",
  api: "按量 API 费用",
  self: "自建成本",
  unknown: "归属未知",
});

function fundingOfValue(value) {
  return typeof value === "string" && FUNDINGS.includes(value) ? value : "unknown";
}

function finiteOrNull(value) {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function emptySlot() {
  return { reference_usd: 0, outlay_usd: 0, tokens: 0, items: 0, unpriced_items: 0 };
}

// items: [{ funding, referenceUsd, outlayUsd, tokens }]
// `fundingOf(item)` may override the item's own `funding` field when the caller
// keeps attribution elsewhere.
function summarizeValueByFunding(items, { fundingOf } = {}) {
  if (!Array.isArray(items)) throw new TypeError("items must be an array");
  if (fundingOf !== undefined && typeof fundingOf !== "function") {
    throw new TypeError("fundingOf must be a function when given");
  }

  const slots = {};
  for (const funding of FUNDINGS) slots[funding] = emptySlot();

  for (const item of items) {
    const funding = fundingOfValue(
      typeof fundingOf === "function" ? fundingOf(item) : item?.funding,
    );
    const slot = slots[funding];
    slot.items += 1;
    slot.tokens += finiteOrNull(item?.tokens) ?? 0;
    const reference = finiteOrNull(item?.referenceUsd ?? item?.reference_usd);
    if (reference === null) slot.unpriced_items += 1;
    else slot.reference_usd += reference;
    const outlay = finiteOrNull(item?.outlayUsd ?? item?.outlay_usd);
    if (outlay !== null) slot.outlay_usd += outlay;
  }

  for (const funding of FUNDINGS) {
    slots[funding].reference_usd = Number(slots[funding].reference_usd.toFixed(6));
    slots[funding].outlay_usd = Number(slots[funding].outlay_usd.toFixed(6));
  }

  return {
    by_funding: slots,
    labels: { ...FUNDING_LABELS },
    axes: {
      reference: "public model rate for the same tokens",
      outlay: "provider-reported charge; not a payment receipt",
      is_receipt: false,
    },
    has_unknown: slots.unknown.items > 0,
    has_unpriced: FUNDINGS.some((funding) => slots[funding].unpriced_items > 0),
  };
}

module.exports = {
  FUNDINGS,
  FUNDING_LABELS,
  fundingOfValue,
  summarizeValueByFunding,
};
