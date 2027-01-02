"use strict";

// Owner-confirmed funding attribution. The owner can explicitly declare how a
// source's usage is funded; the confirmation is stored next to the tracker data
// with its timestamp so every overview response can show why a row is classed
// that way. Unknown sources stay unknown until confirmed or backed by evidence.

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { resolveTrackerPathsSync } = require("../tracker-paths");

const FILENAME = "funding-confirmations.json";
const VERSION = 1;
const CONFIRMABLE = Object.freeze(["free", "subscription", "api", "self"]);
const CONFIRMABLE_SET = new Set(CONFIRMABLE);
const SOURCE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,79}$/;

function confirmationsPath({ home, trackerDir, file } = {}) {
  if (typeof file === "string" && file) return file;
  const dir = typeof trackerDir === "string" && trackerDir
    ? trackerDir
    : resolveTrackerPathsSync({ home }).trackerDir;
  return path.join(dir, FILENAME);
}

function normalizeConfirmations(raw) {
  const out = {};
  const list = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  for (const [source, value] of Object.entries(list)) {
    if (!SOURCE_PATTERN.test(source)) continue;
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const funding = typeof value.funding === "string" ? value.funding.trim().toLowerCase() : "";
    if (!CONFIRMABLE_SET.has(funding)) continue;
    const confirmedAt = typeof value.confirmed_at === "string" && Number.isFinite(Date.parse(value.confirmed_at))
      ? value.confirmed_at : null;
    out[source.toLowerCase()] = { funding, confirmed_at: confirmedAt };
  }
  return out;
}

function loadConfirmationState(opts = {}) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(confirmationsPath(opts), "utf8"));
  } catch {
    return { version: VERSION, confirmations: {} };
  }
  return { version: VERSION, confirmations: normalizeConfirmations(parsed?.confirmations) };
}

function saveConfirmationState(state, opts = {}) {
  const target = confirmationsPath(opts);
  const payload = { version: VERSION, confirmations: normalizeConfirmations(state?.confirmations) };
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temp, target);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch { /* best effort */ }
    throw error;
  }
  return payload;
}

function readConfirmations(opts = {}) {
  return loadConfirmationState(opts).confirmations;
}

function setConfirmation(source, funding, { at = new Date().toISOString(), ...opts } = {}) {
  const key = typeof source === "string" ? source.trim().toLowerCase() : "";
  if (!SOURCE_PATTERN.test(key)) {
    const error = new Error("invalid_source");
    error.code = "invalid_source";
    throw error;
  }
  const state = loadConfirmationState(opts);
  const value = typeof funding === "string" ? funding.trim().toLowerCase() : "";
  if (value === "unknown" || value === "" || value == null) {
    delete state.confirmations[key];
  } else if (CONFIRMABLE_SET.has(value)) {
    state.confirmations[key] = {
      funding: value,
      confirmed_at: Number.isFinite(Date.parse(at)) ? at : new Date().toISOString(),
    };
  } else {
    const error = new Error("invalid_funding");
    error.code = "invalid_funding";
    throw error;
  }
  return saveConfirmationState(state, opts).confirmations;
}

module.exports = {
  FILENAME,
  CONFIRMABLE,
  confirmationsPath,
  readConfirmations,
  setConfirmation,
};
