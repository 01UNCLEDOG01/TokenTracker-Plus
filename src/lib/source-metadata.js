const ACCOUNT_LEVEL_SOURCES = new Set(["cursor", "trae-cn"]);

function normalizeSource(value) {
  return String(value || "").trim().toLowerCase();
}

function getSourceScope(source) {
  return ACCOUNT_LEVEL_SOURCES.has(normalizeSource(source)) ? "account" : "local";
}

function isAccountLevelSource(source) {
  return getSourceScope(source) === "account";
}

// P0 2026-12-21 (OpenAI double-count): `source='openai'` rows in queue.jsonl are
// NOT collected usage. They are the upload projection of the official account
// ledger supplement (`src/lib/sync/openai-supplement-cloud.js`), written so the
// cloud aggregate can receive a dated row. Local statistics derive the same
// supplement from the official ledger itself (`officialSupplementScopeFor` ->
// `applyDailySupplement` / `official_supplement_tokens`), so counting these
// queue rows as local usage AND applying the overlay counted the supplement
// twice (Windows 2026-12-18: 32.9亿 real+supplement counted as 59.7亿, with two
// identical OpenAI 26.8亿 entries). They stay in the queue for upload; local
// aggregation and the pending-overlay fold must skip them.
const OFFICIAL_SUPPLEMENT_SOURCES = new Set(["openai"]);

function isOfficialSupplementSource(source) {
  return OFFICIAL_SUPPLEMENT_SOURCES.has(normalizeSource(source));
}

function isOfficialSupplementRow(row) {
  return Boolean(row) && isOfficialSupplementSource(row.source);
}

function normalizeUsageScope(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (!raw || raw === "all" || raw === "raw") return "all";
  if (raw === "personal" || raw === "local") return "personal";
  return "all";
}

function filterRowsByUsageScope(rows, scope = "all") {
  const normalizedScope = normalizeUsageScope(scope);
  if (normalizedScope === "all") return Array.isArray(rows) ? rows : [];
  return (Array.isArray(rows) ? rows : []).filter((row) => !isAccountLevelSource(row?.source));
}

function listExcludedSources(rows, scope = "all") {
  const normalizedScope = normalizeUsageScope(scope);
  if (normalizedScope === "all") return [];
  const seen = new Set();
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const source = normalizeSource(row?.source);
    if (!source || seen.has(source) || !isAccountLevelSource(source)) continue;
    seen.add(source);
    out.push({ source, source_scope: getSourceScope(source), reason: "account_level_source" });
  }
  return out.sort((a, b) => a.source.localeCompare(b.source));
}

module.exports = {
  getSourceScope,
  isAccountLevelSource,
  isOfficialSupplementSource,
  isOfficialSupplementRow,
  normalizeUsageScope,
  filterRowsByUsageScope,
  listExcludedSources,
};
