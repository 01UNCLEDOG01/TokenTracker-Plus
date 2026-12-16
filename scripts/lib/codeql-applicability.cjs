"use strict";

// Exact mirror of .github/workflows/codeql.yml `paths-ignore`.
// Keep this list narrower-or-equal to CodeQL's real trigger boundary:
// anything that can trigger CodeQL must never be waived here.
const CODEQL_DOCS_IGNORE_PATTERNS = Object.freeze([
  "**.md",
  "docs/**/*.md",
  "docs/**/*.txt",
  ".gitignore",
]);

function normalizeRepoPath(filePath) {
  return String(filePath || "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

function isCodeqlIgnoredPath(filePath) {
  const file = normalizeRepoPath(filePath);
  if (!file) return false;
  // `**.md` already covers `docs/**/*.md`; matching is intentionally exact
  // (case-sensitive) so an unusual extension/case falls through to CodeQL.
  if (file.endsWith(".md")) return true;
  if (file === ".gitignore") return true;
  if (/^docs\/.*\.txt$/.test(file)) return true;
  return false;
}

function classifyCodeqlApplicability(changedFiles) {
  if (!Array.isArray(changedFiles) || changedFiles.length === 0) {
    return {
      applicable: true,
      excludedFiles: [],
      applicableFiles: [],
      reason: "changed-files-missing",
    };
  }
  const files = [...new Set(changedFiles.map(normalizeRepoPath).filter(Boolean))];
  if (files.length === 0) {
    return {
      applicable: true,
      excludedFiles: [],
      applicableFiles: [],
      reason: "changed-files-missing",
    };
  }
  const excludedFiles = [];
  const applicableFiles = [];
  for (const file of files) {
    if (isCodeqlIgnoredPath(file)) excludedFiles.push(file);
    else applicableFiles.push(file);
  }
  return {
    applicable: applicableFiles.length > 0,
    excludedFiles,
    applicableFiles,
    reason: applicableFiles.length > 0 ? "codeql-applicable" : "docs-only",
  };
}

module.exports = {
  CODEQL_DOCS_IGNORE_PATTERNS,
  normalizeRepoPath,
  isCodeqlIgnoredPath,
  classifyCodeqlApplicability,
};
