"use strict";

// Funding attribution — evidence-driven only.
//
// The ruling is explicit: a public model rate proves what a token would have
// cost, never that the owner paid for it; and the absence of subscription
// evidence is not evidence of metered billing. So this module accepts *declared
// evidence* and nothing else. It has no software-name table on purpose: an app's
// identity is independent of how its usage was funded, one app may be funded in
// several ways at once, and a row must never be classed `api` or `subscription`
// merely because it came from a familiar product name.
//
// Anything short of a single, recognized, non-conflicting claim stays `unknown`.

const FUNDING_CLASSES = Object.freeze(["free", "subscription", "api", "self", "unknown"]);

// Evidence kinds an upstream collector may declare. Each one states something
// the owner could point at: a granted allowance, a plan that covers the usage, a
// billing account that charges per token, or a runtime on the owner's own
// hardware.
const EVIDENCE_KINDS = Object.freeze({
  free_grant: "free",            // 免费额度 / 赠送 / 活动奖励 / 明确免费使用
  subscription_coverage: "subscription", // 明确订阅账户 / 套餐 / 订阅覆盖
  metered_billing: "api",        // 明确按量计费账户 / 调用渠道 / 账单
  local_runtime: "self",         // 明确本地推理 / 自托管运行
});

const KIND_SET = new Set(Object.keys(EVIDENCE_KINDS));

function normalizeEvidence(evidence) {
  const claims = new Map();
  const rejected = [];
  const list = Array.isArray(evidence) ? evidence : [];
  for (const item of list) {
    const kind = typeof item?.kind === "string" ? item.kind.trim() : "";
    if (!KIND_SET.has(kind)) {
      // Includes the trap this contract exists to prevent: a product name or a
      // model name handed in as if it were evidence.
      if (kind) rejected.push(kind);
      continue;
    }
    const funding = EVIDENCE_KINDS[kind];
    if (!claims.has(funding)) claims.set(funding, []);
    claims.get(funding).push(kind);
  }
  return { claims, rejected };
}

// Returns { funding, basis, conflicts, rejected } where `basis` names the
// evidence kinds that actually decided the answer. `conflicts` is non-empty when
// two different claims disagree; the row then stays unknown instead of picking a
// winner, and the disagreement is reported so it can be fixed at the source.
function fundingFromEvidence(evidence) {
  const { claims, rejected } = normalizeEvidence(evidence);
  const classes = [...claims.keys()];
  if (classes.length === 1) {
    return {
      funding: classes[0],
      basis: claims.get(classes[0]).slice().sort(),
      conflicts: [],
      rejected,
    };
  }
  if (classes.length > 1) {
    const conflicts = classes.slice().sort().map((funding) => ({ funding, kinds: claims.get(funding).slice().sort() }));
    return { funding: "unknown", basis: [], conflicts, rejected };
  }
  return { funding: "unknown", basis: [], conflicts: [], rejected };
}

// Whether a funding answer may be used as an attribution at all. `unknown` is a
// valid, honest state; it is simply never promoted to a concrete class.
function isAttributed(result) {
  return Boolean(result) && FUNDING_CLASSES.includes(result.funding) && result.funding !== "unknown";
}

module.exports = {
  FUNDING_CLASSES,
  EVIDENCE_KINDS,
  fundingFromEvidence,
  isAttributed,
};
