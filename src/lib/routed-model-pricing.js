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

// The revalidation window for the memoized override. resolvePricingModel runs
// once per usage bucket of every routed-model session, and each call used to
// pay a full tracker-path resolution (existsSync chain) plus a statSync — in a
// 2,632-session cold rebuild that came to ~3.1 s of pure syscall overhead in
// the CPU profile. A hand-edited config file only needs second-level freshness,
// so reads inside this window reuse the memo without touching the disk.
const OVERRIDE_REVALIDATE_MS = 1000;

// resolved tracker dir per home: a pure function of home + TOKENTRACKER_HOME,
// both fixed for the lifetime of a process, so the existsSync probe only has to
// happen once per home.
const trackerDirByHome = new Map();

// Alongside pet-prefs.json in the tracker data dir: this is a user-authored
// config file, not a cache, so it shares the tracker dir with the other
// hand-editable preferences.
function overridePath({ home } = {}) {
  const key = `${home ?? ""}\u0000${process.env.TOKENTRACKER_HOME ?? ""}`;
  let trackerDir = trackerDirByHome.get(key);
  if (trackerDir === undefined) {
    trackerDir = resolveTrackerPathsSync({ home }).trackerDir;
    trackerDirByHome.set(key, trackerDir);
  }
  return path.join(trackerDir, FILENAME);
}

// {"routed-model": "qwen4-max"} → the priced SKU, or null when the file is
// absent, unreadable, malformed, or the mapping is blank. Never throws: a
// broken override file must degrade to "unpriced", not to an error page.
function readRoutedModelOverride({ home } = {}) {
  const target = overridePath({ home });
  const now = Date.now();
  if (
    overrideMemo
    && overrideMemo.path === target
    && now - overrideMemo.checkedAt < OVERRIDE_REVALIDATE_MS
  ) {
    return overrideMemo.value;
  }
  let statKey = null;
  try {
    const stat = fs.statSync(target);
    statKey = `${stat.mtimeMs}:${stat.size}`;
  } catch {
    statKey = null;
  }
  if (overrideMemo && overrideMemo.path === target && overrideMemo.statKey === statKey) {
    overrideMemo.checkedAt = now;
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
  overrideMemo = { path: target, statKey, value, checkedAt: now };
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