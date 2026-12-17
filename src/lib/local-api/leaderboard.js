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
  }) {
  await ensurePricingLoaded();
  const { rows } = await scopedRowsForUrl(url);
  const { projectRows } = await readProjectUsageContext(qp, url);
  json(res, computeLocalLeaderboard(rows, projectRows, {
    period: url.searchParams.get("period") || "week",
    nowMs: Date.now(),
    displayName: getSystemDeviceName(),
    machineId: getOrCreateMachineId(qp),
    timeZoneContext: getTimeZoneContext(url),
  }));
  return true;
}

module.exports = { handleLocalLeaderboard };
