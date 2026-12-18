"use strict";

// Isolated temp-directory helpers for parity / fixture tests.
//
// On macOS `os.tmpdir()` resolves to `/var/folders/...`, but Node populates
// `require.cache` keys from the realpath (`/private/var/folders/...`), because
// `/var` is a symlink to `/private/var`. Prefix assertions built from the
// raw mkdtemp path therefore fail against cache keys. On Windows realpath also
// canonicalizes drive-letter casing and backslash separators.
//
// We normalize every temp dir through `realpathSync` at creation time and keep
// the comparison layer symmetric; no platform-specific path is hard-coded.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Create a temp dir and return its canonical (realpath) form. Falls back to the
// raw path if realpath fails (e.g. dir already removed between calls).
function makeTempDir(prefix) {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fs.realpathSync(raw);
  } catch {
    return raw;
  }
}

// Canonicalize a path for symmetric prefix comparison: realpath, normalize,
// unify separators to `/`, and lowercase on Windows. Input may be a non-existent
// path; realpath failures are swallowed and the normalized input is returned.
function canonicalPath(p) {
  let out = p;
  try {
    out = fs.realpathSync(p);
  } catch {
    out = path.normalize(out);
  }
  out = out.replace(/\\/g, "/");
  if (process.platform === "win32") out = out.toLowerCase();
  return out;
}

module.exports = { makeTempDir, canonicalPath };
