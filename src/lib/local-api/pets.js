"use strict";

const fs = require("node:fs");

function sendPetCatalog({ url, res, json, pets }) {
  if (url.searchParams.get("scope") === "codex") {
    const importable = pets.listCodexImportablePets();
    json(res, { importable, codexDetected: importable.length > 0 });
    return true;
  }
  json(res, {
    pets: pets.listInstalledPets(),
    hiddenBuiltinIds: pets.readHiddenBuiltinIds(),
  });
  return true;
}

function sendPetPreferences({ res, json, prefsFile }) {
  // Missing file = the user never picked anything (pet falls back to its
  // default rows). An existing file with an empty array = the user
  // unchecked everything — that must read back as [] so the pet drops the
  // stale rows instead of keeping them forever.
  let limitRows = null;
  let prefsExists = false;
  try {
    const parsed = JSON.parse(fs.readFileSync(prefsFile, "utf8"));
    prefsExists = true;
    if (Array.isArray(parsed?.limitRows)) limitRows = parsed.limitRows;
  } catch {
    // Never written yet (or mid-rename, which the atomic write prevents).
  }
  json(res, { limitRows: prefsExists && limitRows === null ? [] : limitRows });
  return true;
}

module.exports = { sendPetCatalog, sendPetPreferences };
