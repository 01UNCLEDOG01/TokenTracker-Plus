#!/usr/bin/env node
/**
 * scripts/report-perks-audit.cjs
 *
 * Generates docs/PERKS-AUDIT.md from the actual data file instead of keeping a
 * hand-maintained list. It reports the RECORDED evidence (checkedAt/sourceUrl/
 * offers), not a claim that every card was re-verified today. Status labels:
 *
 *   verified-recent   checked within 7 days
 *   verified-cycle    checked within the card's staleness tier
 *   stale             older than the tier
 *   archived          retired card with no active offer
 *   third-party-only  sourceUrl is AIHOT (reference, not official)
 */
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const OUT = path.join(ROOT, "docs", "PERKS-AUDIT.md");

function daysAgo(date) {
  return Math.floor((Date.now() - Date.parse(date + "T00:00:00Z")) / 86400000);
}

function tierDays(row) {
  const offers = Array.isArray(row.offers) ? row.offers : [];
  const soon = offers.some((offer) => offer.status === "active" && offer.endsAt && offer.endsAt.slice(0, 10) <= new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10));
  if (soon || offers.some((offer) => offer.kind === "trial" || offer.kind === "contest")) return 7;
  if (row.category?.includes("daily_claim") || row.category?.includes("monthly_claim")
    || offers.some((offer) => offer.claimCycle === "daily" || offer.claimCycle === "monthly")) return 14;
  return 30;
}

function statusOf(row) {
  const offers = Array.isArray(row.offers) ? row.offers : [];
  if (row.retired && !offers.some((offer) => offer.status === "active")) return "archived";
  if (String(row.sourceUrl || "").includes("aihot.news")) return "third-party-only";
  const age = daysAgo(row.checkedAt);
  if (age <= 7) return "verified-recent";
  if (age <= tierDays(row)) return "verified-cycle";
  return "stale";
}

(async () => {
  const { PERK_PROVIDERS } = await import("../dashboard/src/data/perksData.js");
  const { PERKS_CLAIM_YUAN } = await import("../dashboard/src/data/perks-claim-yuan.js");
  const tiers = {};
  const statuses = {};
  const kinds = {};
  const offerStatuses = {};
  let offers = 0;
  for (const row of PERK_PROVIDERS) {
    tiers[row.badgeType] = (tiers[row.badgeType] || 0) + 1;
    const status = statusOf(row);
    statuses[status] = (statuses[status] || 0) + 1;
    for (const offer of row.offers || []) {
      offers += 1;
      kinds[offer.kind] = (kinds[offer.kind] || 0) + 1;
      offerStatuses[offer.status] = (offerStatuses[offer.status] || 0) + 1;
    }
  }
  const lines = [];
  lines.push("# Perks audit inventory");
  lines.push("");
  lines.push("_Generated from `dashboard/src/data/perksData.js` by `npm run report:perks`. This is an inventory of recorded evidence, not a fresh official re-verification of all 88 providers._");
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("|---|---|");
  lines.push(`| Providers | ${PERK_PROVIDERS.length} |`);
  lines.push(`| Offers (independent benefit rows) | ${offers} |`);
  lines.push(`| Priced providers in audit table | ${Object.keys(PERKS_CLAIM_YUAN).length} |`);
  lines.push(`| Tier distribution | ${Object.entries(tiers).map(([k, v]) => k + ": " + v).join(" · ")} |`);
  lines.push(`| Evidence status | ${Object.entries(statuses).map(([k, v]) => k + ": " + v).join(" · ")} |`);
  lines.push(`| Offer kinds | ${Object.entries(kinds).map(([k, v]) => k + ": " + v).join(" · ")} |`);
  lines.push(`| Offer statuses | ${Object.entries(offerStatuses).map(([k, v]) => k + ": " + v).join(" · ")} |`);
  lines.push("");
  lines.push("## Provider inventory");
  lines.push("");
  lines.push("| ID | Provider | Tier | Checked | Cycles | Offers | Evidence | Source host |");
  lines.push("|---|---|---|---|---|---|---|---|");
  for (const row of [...PERK_PROVIDERS].sort((a, b) => a.id.localeCompare(b.id))) {
    const cycleSet = new Set();
    for (const cycle of row.claimCycles || []) {
      if (["daily", "monthly", "once"].includes(cycle)) cycleSet.add(cycle);
    }
    if (row.category?.includes("daily_claim")) cycleSet.add("daily");
    if (row.category?.includes("monthly_claim")) cycleSet.add("monthly");
    for (const offer of row.offers || []) {
      if (["daily", "monthly", "once"].includes(offer.claimCycle)) cycleSet.add(offer.claimCycle);
    }
    const cycles = ["daily", "monthly", "once"].filter((cycle) => cycleSet.has(cycle));
    let host = "";
    try { host = new URL(row.sourceUrl).host; } catch { /* ignore */ }
    const offerSummary = (row.offers || []).map((offer) => offer.offerId + "(" + offer.status + ")").join("<br>") || "—";
    lines.push(`| ${row.id} | ${row.name} | ${row.badgeType} | ${row.checkedAt} | ${cycles.join(", ") || "—"} | ${offerSummary} | ${statusOf(row)} | ${host} |`);
  }
  lines.push("");
  lines.push("## Known verification gaps");
  lines.push("");
  for (const row of PERK_PROVIDERS.filter((row) => ["stale", "third-party-only"].includes(statusOf(row)))) {
    lines.push(`- **${row.id}** (${statusOf(row)}): ${row.checkedAt}, ${row.sourceUrl}`);
  }
  if (!PERK_PROVIDERS.some((row) => ["stale", "third-party-only"].includes(statusOf(row)))) {
    lines.push("- None recorded.");
  }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, lines.join("\n") + "\n");
  console.log(`report:perks wrote ${path.relative(ROOT, OUT)} (${PERK_PROVIDERS.length} providers, ${offers} offers)`);
})();
