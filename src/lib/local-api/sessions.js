"use strict";

const path = require("node:path");

async function handleSessionInsights({
    url,
    res,
    json,
    qp,
    sessionsWarmupInFlight,
    readSessionSidecarRows,
    loadSessionQueueRows,
    getTimeZoneContext,
  }) {
  const from = url.searchParams.get("from") || "";
  const to = url.searchParams.get("to") || "";
  const refresh = ["1", "true"].includes(url.searchParams.get("refresh"));
  try {
    const { buildSessionAnalytics, summarizeSessions, sessionsToCsv, applyQoderSessionUsageEstimates, applyWallClockSpeed } = require("../session-analytics");
    // Streamed during the warm-up window — see readSessionSidecarRows().
    const sessions = sessionsWarmupInFlight()
      ? await readSessionSidecarRows(path.join(path.dirname(qp), "session.queue.jsonl"))
      : await buildSessionAnalytics({ force: refresh });
    applyQoderSessionUsageEstimates(sessions, await loadSessionQueueRows());
    for (const session of sessions) applyWallClockSpeed(session);
    const wantsCsv = url.searchParams.get("format") === "csv";
    const includeSessions = wantsCsv || ["1", "true"].includes(url.searchParams.get("include_sessions"));
    const result = summarizeSessions(sessions, { from, to, includeSessions, ...getTimeZoneContext(url) });
    if (wantsCsv) {
      const includePrecision = ["1", "true"].includes(url.searchParams.get("include_precision"));
      const content = sessionsToCsv(result.sessions, { includePrecision });
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", "attachment; filename=tokentracker-sessions.csv");
      res.end(content);
      return true;
    }
    json(res, { from, to, ...result });
  } catch (error) {
    json(res, { available: false, error: error?.message || "Session analytics failed" }, 500);
  }
  return true;
}

module.exports = { handleSessionInsights };
