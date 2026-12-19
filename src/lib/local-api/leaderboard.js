"use strict";

async function handleLocalLeaderboard({
    url,
    res,
    json,
    qp,
    ensurePricingLoaded,
    scopedRowsForUrl,
    readProjectUsageContext,
    computeLocalLeaderboard,
    getSystemDeviceName,
    getOrCreateMachineId,
    getTimeZoneContext,
    officialSupplementScopeFor,
  }) {
  await ensurePricingLoaded();
  const { rows, scope } = await scopedRowsForUrl(url);
  const { projectRows } = await readProjectUsageContext(qp, url);
  json(res, computeLocalLeaderboard(rows, projectRows, {
    period: url.searchParams.get("period") || "week",
    nowMs: Date.now(),
    displayName: getSystemDeviceName(),
    machineId: getOrCreateMachineId(qp),
    timeZoneContext: getTimeZoneContext(url),
    // TT-OAI-V4 W07: rank on the same total the rest of the app reports.
    supplementScope: typeof officialSupplementScopeFor === "function" ? officialSupplementScopeFor(scope) : null,
  }));
  return true;
}

module.exports = { handleLocalLeaderboard };
