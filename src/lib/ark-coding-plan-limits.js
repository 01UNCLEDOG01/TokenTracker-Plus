"use strict";

// Ark Coding Plan (火山方舟 Coding Plan) quota monitoring.
//
// Coding Plan (Lite/Pro) and Agent Plan (Small/Medium/Large/Max) are
// two parallel subscription products that each refresh on three windows —
// 5-hour (session for Coding Plan, 5h for Agent Plan), weekly and monthly —
// and are shared by compatible coding tools (Claude Code, Codex CLI,
// OpenCode, TRAE, ...). Official docs present them as parallel, not
// successor/replacement. TokenTracker already counts those tools' token
// consumption from their local files, so this module deliberately adds
// NO consumption source. It only surfaces the subscription quota
// percentage, which is otherwise only visible in the Volcano console web
// page. Agent Plan is handled by a separate provider module
// `ark-agent-plan-limits.js` (dual Provider, issue #555).
//
// The quota is read through the user's own `arkcli` binary
// (`arkcli usage plan --format json`), which is already installed and logged
// in for users of the Ark CLI ecosystem. Feature-detected: when `arkcli` is
// missing, the provider simply reports `configured: false` and stays out of
// the way. Mirrors qoder-limits.js; shares the command runner with
// usage-limits.js through ./command-runner (no circular dependency).
// Shared cache/CLI/parsing logic lives in ./ark-plan-limits-shared; this
// adapter keeps the Coding Plan product identity and its public exports.

const {
  arkProfileIdentity,
  hasArkCliInstallEvidence,
  percentFromPeriod,
  createArkPlanLimitsProvider,
} = require("./ark-plan-limits-shared");

// arkcli period label -> canonical window slot.
// Coding Plan uses `session` for the 5-hour rolling window; Agent Plan
// uses `5h`. `weekly` and `monthly` are shared. `daily` (Agent Plan
// visual quota) is intentionally not surfaced — it is a separate
// per-day visual bucket that does not fit the three-window panel.
const ARK_PERIOD_WINDOW = {
  session: "primary_window",
  "5h": "primary_window",
  weekly: "secondary_window",
  monthly: "tertiary_window",
};

// Coding Plan personal product. Team products (coding-plan-team) are
// seat-scoped and not surfaced in this personal-quota panel.
const ARK_PERSONAL_PRODUCTS = ["coding-plan"];
const ARK_PRODUCT_PRIORITY = ["coding-plan"];

const provider = createArkPlanLimitsProvider({
  planName: "Ark Coding Plan",
  cacheFileName: "ark-coding-plan-limits-cache.json",
  personalProducts: ARK_PERSONAL_PRODUCTS,
  productPriority: ARK_PRODUCT_PRIORITY,
  periodWindow: ARK_PERIOD_WINDOW,
});

function normalizeArkPlansResponse(body) {
  return provider.normalizeArkPlansResponse(body);
}

function normalizeArkCodingPlanResponse(body) {
  return provider.normalizeArkPlanResponse(body);
}

function readArkCodingPlanLimitsCache(options = {}) {
  return provider.readCache(options);
}

function writeArkCodingPlanLimitsCache(limits, options = {}) {
  return provider.writeCache(limits, options);
}

function fetchArkCodingPlanLimits(options = {}) {
  return provider.fetchLimits(options);
}

function resolveArkProductItem(items) {
  return provider.resolveArkProductItem(items);
}

module.exports = {
  ARK_PERIOD_WINDOW,
  ARK_PERSONAL_PRODUCTS,
  ARK_PRODUCT_PRIORITY,
  normalizeArkPlansResponse,
  arkProfileIdentity,
  normalizeArkCodingPlanResponse,
  readArkCodingPlanLimitsCache,
  writeArkCodingPlanLimitsCache,
  hasArkCliInstallEvidence,
  fetchArkCodingPlanLimits,
  // exposed for testing
  resolveArkProductItem,
  percentFromPeriod,
};
