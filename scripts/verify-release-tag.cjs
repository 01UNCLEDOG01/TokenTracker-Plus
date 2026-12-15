#!/usr/bin/env node
"use strict";

/**
 * Verifies a release tag against the repository's accepted commit SHA and
 * version metadata without modifying any git refs.
 *
 * Usage:
 *   node scripts/verify-release-tag.cjs --tag v1.59.0 [--expected-sha <sha>]
 */
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");

function parseArgs(argv) {
  const out = { tag: null, expectedSha: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--tag" && argv[i + 1]) {
      out.tag = argv[++i];
    } else if (argv[i] === "--expected-sha" && argv[i + 1]) {
      out.expectedSha = argv[++i];
    }
  }
  return out;
}

function git(args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
}

function verifyReleaseTag({ tag, expectedSha = null } = {}) {
  if (!tag || !/^v\d+\.\d+\.\d+$/.test(tag)) {
    throw new Error(`Invalid or missing --tag (expected vX.Y.Z): ${tag}`);
  }
  const ref = `refs/tags/${tag}`;
  const refType = git(["cat-file", "-t", ref]);
  const tagKind = refType === "tag" ? "annotated" : refType === "commit" ? "lightweight" : refType;
  const targetSha = git(["rev-list", "-n1", ref]);

  if (expectedSha) {
    const resolvedExpected = git(["rev-parse", expectedSha]);
    if (targetSha !== resolvedExpected) {
      throw new Error(`Tag ${tag} points to ${targetSha}, expected ${resolvedExpected}`);
    }
  }

  const pkgRaw = git(["show", `${targetSha}:package.json`]);
  const pkgVersion = JSON.parse(pkgRaw).version;
  const expectedVersion = tag.slice(1);
  if (pkgVersion !== expectedVersion) {
    throw new Error(`Tag ${tag} package.json version (${pkgVersion}) != ${expectedVersion}`);
  }

  const csprojRaw = git(["show", `${targetSha}:TokenTrackerWin/TokenTrackerWin.csproj`]);
  const csprojMatch = csprojRaw.match(/<Version>([^<]+)<\/Version>/);
  const csprojVersion = csprojMatch ? csprojMatch[1].trim() : null;
  if (csprojVersion !== expectedVersion) {
    throw new Error(`Tag ${tag} TokenTrackerWin.csproj version (${csprojVersion}) != ${expectedVersion}`);
  }

  return {
    ok: true,
    tag,
    tagKind,
    targetSha,
    pkgVersion,
    csprojVersion,
  };
}

if (require.main === module) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const result = verifyReleaseTag(args);
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

module.exports = { verifyReleaseTag };
