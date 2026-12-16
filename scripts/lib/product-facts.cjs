"use strict";

const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_ROOT = path.resolve(__dirname, "../..");

function readUtf8(root, relPath) {
  const fullPath = path.isAbsolute(relPath) ? relPath : path.join(root, relPath);
  return fs.readFileSync(fullPath, "utf8");
}

function parseExportedJsonArray(source, literalName, label = literalName) {
  const marker = `export const ${literalName} = [`;
  const start = source.indexOf(marker);
  if (start < 0) {
    throw new Error(`${literalName} not found in ${label}`);
  }
  const body = source.slice(start + `export const ${literalName} = `.length);
  let depth = 0;
  let inString = false;
  let escapeNext = false;
  let end = -1;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (inString) {
      if (escapeNext) {
        escapeNext = false;
      } else if (ch === "\\") {
        escapeNext = true;
      } else if (ch === "\"") {
        inString = false;
      }
      continue;
    }
    if (ch === "\"") {
      inString = true;
    } else if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end < 0) {
    throw new Error(`${literalName} is not balanced in ${label}`);
  }
  return JSON.parse(body.slice(0, end + 1));
}

function parseBracketedStringArray(source, declarationPattern, label) {
  const match = source.match(declarationPattern);
  if (!match) {
    throw new Error(`${label} declaration not found`);
  }
  return [...match[1].matchAll(/^\s*"([^"]+)",?$/gm)].map((m) => m[1]);
}

function readBadgeCatalogEntries(root = DEFAULT_ROOT) {
  const source = readUtf8(root, "dashboard/src/ui/achievements/badge-catalog.js");
  const entries = [];
  for (const match of source.matchAll(/\{\s*id:\s*"([a-z0-9_]+)"([^\n]*)/g)) {
    const artMatch = match[2].match(/art:\s*"([^"]+)"/);
    entries.push({
      id: match[1],
      art: artMatch ? artMatch[1] : null,
    });
  }
  return entries;
}

function readBadgeIds(root = DEFAULT_ROOT) {
  return readBadgeCatalogEntries(root).map((entry) => entry.id);
}

function readTitleEntries(root = DEFAULT_ROOT) {
  const source = readUtf8(root, "dashboard/src/ui/achievements/title-registry.js");
  const entries = [];
  for (const match of source.matchAll(/\{\s*id:\s*"([a-z0-9_]+)",\s*difficulty:\s*([0-9.]+)/g)) {
    const start = match.index;
    const end = source.indexOf("\n  }", start);
    const block = end >= 0 ? source.slice(start, end) : source.slice(start, start + 600);
    const shortMatch = block.match(/shortName:\s*"([^"]+)"/);
    const nameMatch = block.match(/name:\s*"([^"]+)"/);
    entries.push({
      id: match[1],
      difficulty: Number(match[2]),
      shortName: shortMatch ? shortMatch[1] : null,
      name: nameMatch ? nameMatch[1] : null,
    });
  }
  return entries;
}

function readTitleIds(root = DEFAULT_ROOT) {
  return readTitleEntries(root).map((entry) => entry.id);
}

function readLimitProviderIds(root = DEFAULT_ROOT) {
  const source = readUtf8(root, "dashboard/src/lib/limits-providers.js");
  return parseBracketedStringArray(
    source,
    /export const LIMIT_PROVIDER_IDS = \[([\s\S]*?)\];/,
    "LIMIT_PROVIDER_IDS in dashboard/src/lib/limits-providers.js",
  );
}

function readSupportedToolIds(root = DEFAULT_ROOT) {
  const source = readUtf8(root, "src/commands/init.js");
  return parseBracketedStringArray(
    source,
    /const SUPPORTED_PROVIDERS = \[([\s\S]*?)\];/,
    "SUPPORTED_PROVIDERS in src/commands/init.js",
  );
}

function readPerksData(root = DEFAULT_ROOT, dataPath = "dashboard/src/data/perksData.js") {
  const fullPath = path.isAbsolute(dataPath) ? dataPath : path.join(root, dataPath);
  const label = path.relative(root, fullPath).replace(/\\/g, "/");
  const source = fs.readFileSync(fullPath, "utf8");
  return {
    categories: parseExportedJsonArray(source, "PERK_CATEGORIES", label),
    providers: parseExportedJsonArray(source, "PERK_PROVIDERS", label),
  };
}

function readHeatmapQuantiles(root = DEFAULT_ROOT) {
  const source = readUtf8(root, "dashboard/src/lib/activity-heatmap.ts");
  return [...source.matchAll(/quantile\(\s*allValues\s*,\s*([\d.]+)\s*\)/g)]
    .map((m) => Number(m[1]) * 100)
    .filter((n) => Number.isFinite(n))
    .map((n) => `P${String(Number(n.toFixed(1)))}`);
}

function collectProductFacts(root = DEFAULT_ROOT) {
  const badgeIds = readBadgeIds(root);
  const titleIds = readTitleIds(root);
  const limitIds = readLimitProviderIds(root);
  const toolIds = readSupportedToolIds(root);
  const { providers: perkProviders } = readPerksData(root);
  const quantiles = readHeatmapQuantiles(root);

  return {
    badgeCount: badgeIds.length,
    titleCount: titleIds.length,
    limitCount: limitIds.length,
    toolCount: toolIds.length,
    perkCount: perkProviders.length,
    quantiles,
    badgeIds,
    titleIds,
    limitIds,
    toolIds,
    perkProviders,
  };
}

module.exports = {
  DEFAULT_ROOT,
  parseExportedJsonArray,
  readBadgeCatalogEntries,
  readBadgeIds,
  readTitleEntries,
  readTitleIds,
  readLimitProviderIds,
  readSupportedToolIds,
  readPerksData,
  readHeatmapQuantiles,
  collectProductFacts,
};
