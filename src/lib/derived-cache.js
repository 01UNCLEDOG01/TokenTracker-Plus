"use strict";

// The root is configured locally (not by the HTTP request). Callers supply a
// fixed cache basename. These are disposable derived data, not a user ledger.
const fs = require("node:fs");
const path = require("node:path");
const { writeJsonAtomicSync } = require("./atomic-json");
const { readTextFileNoFollow } = require("./official-account/append-only-store");

function derivedCachePath(trustedRoot, basename) {
  if (typeof basename !== "string" || !/^[a-z0-9-]+\.json$/.test(basename)) throw new TypeError("invalid derived cache basename");
  const root = path.resolve(trustedRoot);
  // Honor locally configured directory aliases, including a new cache root
  // below an existing alias. The request cannot change this resolved root.
  const tail = [];
  let existing = root;
  for (;;) {
    try {
      return path.join(fs.realpathSync(existing), ...tail, basename);
    } catch (error) {
      const parent = path.dirname(existing);
      if (error?.code !== "ENOENT" || parent === existing) return path.join(root, basename);
      tail.unshift(path.basename(existing));
      existing = parent;
    }
  }
}

function rootStillMatches(filePath, create = false) {
  const root = path.dirname(filePath);
  if (create) fs.mkdirSync(root, { recursive: true });
  const canonical = fs.realpathSync(root);
  const same = process.platform === "win32" ? canonical.toLowerCase() === root.toLowerCase() : canonical === root;
  return same && fs.statSync(root).isDirectory();
}

function readDerivedJson(filePath, maxBytes) {
  try {
    if (!rootStillMatches(filePath)) return null;
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const raw = readTextFileNoFollow(filePath);
    return typeof raw === "string" && Buffer.byteLength(raw) <= maxBytes ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeDerivedJson(filePath, value, maxBytes) {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile()) return false;
  } catch (error) {
    if (error?.code !== "ENOENT") return false;
  }
  try {
    if (Buffer.byteLength(JSON.stringify(value, null, 2) + "\n") > maxBytes || !rootStillMatches(filePath, true)) return false;
    writeJsonAtomicSync(filePath, value);
    return true;
  } catch {
    return false;
  }
}

function invalidateDerivedJson(filePath) {
  try {
    if (rootStillMatches(filePath) && fs.lstatSync(filePath).isFile()) fs.unlinkSync(filePath);
  } catch { /* missing or unsafe derived cache; keep it untouched */ }
}

module.exports = { derivedCachePath, readDerivedJson, writeDerivedJson, invalidateDerivedJson };
