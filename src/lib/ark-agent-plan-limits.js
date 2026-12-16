"use strict";

// Ark Agent Plan (火山方舟 Agent Plan) quota monitoring.
//
// Agent Plan (Small/Medium/Large/Max) and Coding Plan (Lite/Pro) are
// two parallel subscription products that each refresh on three windows —
// 5-hour (5h for Agent Plan, session for Coding Plan), weekly and monthly —
// and are shared by compatible coding tools (Claude Code, Codex CLI,
// OpenCode, TRAE, ...). Official docs present them as parallel, not
// successor/replacement. TokenTracker already counts those tools' token
// consumption from their local files, so this module deliberately adds
// NO consumption source. It only surfaces the subscription quota
// percentage, which is otherwise only visible in the Volcano console web
// page. Coding Plan is handled by a separate provider module
// `ark-coding-plan-limits.js` (dual Provider, issue #555).
//
// The quota is read through the user's own `arkcli` binary
// (`arkcli usage plan --format json`), which is already installed and logged
// in for users of the Ark CLI ecosystem. Feature-detected: when `arkcli` is
// missing, the provider simply reports `configured: false` and stays out of
// the way. Mirrors ark-coding-plan-limits.js; shares the command runner with
// usage-limits.js through ./command-runner (no circular dependency).
// Shared cache/CLI/parsing logic lives in ./ark-plan-limits-shared; this
// adapter keeps the Agent Plan product identity and its public exports.

const {
  arkProfileIdentity,
  hasArkCliInstallEvidence,
  percentFromPeriod,
  createArkPlanLimitsProvider,
} = require("./ark-plan-limits-shared");

// arkcli period label -> canonical window slot.
// Agent Plan uses `5h` for the 5-hour rolling window; `daily` is a
// visual-only quota not shown in the 3-window panel.
const ARK_PERIOD_WINDOW = {
  "5h": "primary_window",
  session: "primary_window",
  weekly: "secondary_window",
  monthly: "tertiary_window",
};

// Agent Plan personal product. Team products (agent-plan-team) are
// seat-scoped and not surfaced in this personal-quota panel.
const ARK_PERSONAL_PRODUCTS = ["agent-plan"];
const ARK_PRODUCT_PRIORITY = ["agent-plan"];

const provider = createArkPlanLimitsProvider({
  planName: "Ark Agent Plan",
  cacheFileName: "ark-agent-plan-limits-cache.json",
  personalProducts: ARK_PERSONAL_PRODUCTS,
  productPriority: ARK_PRODUCT_PRIORITY,
  periodWindow: ARK_PERIOD_WINDOW,
});

function normalizeArkAgentPlansResponse(body) {
  return provider.normalizeArkPlansResponse(body);
}
// Backwards-compat alias used by older callers
const normalizeArkPlansResponse = normalizeArkAgentPlansResponse;

function normalizeArkAgentPlanResponse(body) {
  return provider.normalizeArkPlanResponse(body);
}
// Alias for shared shape
const normalizeArkCodingPlanResponse = normalizeArkAgentPlanResponse;

function readArkAgentPlanLimitsCache(options = {}) {
  return provider.readCache(options);
}

function writeArkAgentPlanLimitsCache(limits, options = {}) {
  return provider.writeCache(limits, options);
}

function fetchArkAgentPlanLimits(options = {}) {
  return provider.fetchLimits(options);
}

function resolveArkProductItem(items) {
  return provider.resolveArkProductItem(items);
}

module.exports = {
  ARK_PERIOD_WINDOW,
  ARK_PERSONAL_PRODUCTS,
  ARK_PRODUCT_PRIORITY,
  normalizeArkAgentPlansResponse,
  normalizeArkPlansResponse,
  arkProfileIdentity,
  normalizeArkAgentPlanResponse,
  normalizeArkCodingPlanResponse,
  readArkAgentPlanLimitsCache,
  writeArkAgentPlanLimitsCache,
  hasArkCliInstallEvidence,
  fetchArkAgentPlanLimits,
  resolveArkProductItem,
  percentFromPeriod,
};
