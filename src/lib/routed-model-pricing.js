"use strict";

// Manual pricing override for anonymized routed models.
//
// TeleAgent routes every model call through its NewApi gateway and the stored
// modelID is confidential, so session-analytics collapses it to the generic
// `routed-model` label before anything is persisted. The priced-SKU table may
// well carry a price for the model the gateway actually serves (the owner
// knows which one), but no persisted field can ever say so — that is the
// anonymization working as designed.
//
// This module is the deliberate escape hatch: the owner writes the mapping
// themselves (`routed-model-pricing.json` in the tracker root) and priced
// rows follow it. Nothing is inferred, nothing is persisted back onto the
// session, and an absent/blank mapping keeps the honest "unpriced" state.

const fs = require("node:fs");
const path = require("node:path");
const { resolveTrackerPathsSync } = require("./tracker-paths");

const FILENAME = "routed-model-pricing.json";
const ROUTED_MODEL_LABEL = "routed-model";
const ROUTED_SOURCE = "teleagent";

// repriceSessionRecord runs per session row (thousands per build), so the
// override read is memoized by file stat; a changed file re-reads.
let overrideMemo = null;

// Alongside pet-prefs.json in the tracker data dir: this is a user-authored
// config file, not a cache, so it shares the tracker dir with the other
// hand-editable preferences.
function overridePath({ home } = {}) {
  return path.join(resolveTrackerPathsSync({ home }).trackerDir, FILENAME);
}

// {"routed-model": "qwen4-max"} → the priced SKU, or null when the file is
// absent, unreadable, malformed, or the mapping is blank. Never throws: a
// broken override file must degrade to "unpriced", not to an error page.
function readRoutedModelOverride({ home } = {}) {
  const target = overridePath({ home });
  let statKey = null;
  try {
    const stat = fs.statSync(target);
    statKey = `${stat.mtimeMs}:${stat.size}`;
  } catch {
    statKey = null;
  }
  if (overrideMemo && overrideMemo.path === target && overrideMemo.statKey === statKey) {
    return overrideMemo.value;
  }
  let value = null;
  try {
    const raw = JSON.parse(fs.readFileSync(target, "utf8"));
    const mapped = typeof raw?.["routed-model"] === "string" ? raw["routed-model"].trim() : "";
    value = mapped || null;
  } catch {
    value = null;
  }
  overrideMemo = { path: target, statKey, value };
  return value;
}

function writeRoutedModelOverride(value, { home } = {}) {
  const target = overridePath({ home });
  const payload = value && String(value).trim()
    ? { "routed-model": String(value).trim() }
    : {};
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(payload, null, 2));
  overrideMemo = null;
}

// The model a session row should be priced with: the override when this row
// is an anonymized routed-model row, otherwise the row's own model.
function resolvePricingModel({ model, source, home } = {}) {
  if (String(source) === ROUTED_SOURCE && String(model || "") === ROUTED_MODEL_LABEL) {
    return readRoutedModelOverride({ home }) || model;
  }
  return model;
}

module.exports = {
  FILENAME,
  ROUTED_MODEL_LABEL,
  readRoutedModelOverride,
  writeRoutedModelOverride,
  resolvePricingModel,
};