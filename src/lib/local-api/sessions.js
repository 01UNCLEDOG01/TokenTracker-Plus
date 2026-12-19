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
  const awaitInflight = ["1", "true"].includes(url.searchParams.get("await_inflight"));
  const wantsCsv = url.searchParams.get("format") === "csv";
  try {
    const sessionAnalytics = require("../session-analytics");
    const {
      buildSessionAnalytics,
      summarizeSessions,
      sessionsToCsv,
      applyQoderSessionUsageEstimates,
      applyWallClockSpeed,
      peekCachedSessionAnalytics,
      awaitInflightSessionAnalytics,
    } = sessionAnalytics;
    const canUseSwr = !refresh && !awaitInflight && !wantsCsv
      && typeof peekCachedSessionAnalytics === "function"
      && buildSessionAnalytics === sessionAnalytics._defaultBuildSessionAnalytics;
    let sessions = null;
    let swrFlags = null;
    if (canUseSwr) {
      const peek = peekCachedSessionAnalytics();
      if (peek) {
        sessions = peek.rows;
        if (peek.stale) {
          // Revalidate in the background; the single-flight guard inside
          // buildSessionAnalytics coalesces concurrent refreshes per home.
          buildSessionAnalytics().catch((error) => {
            console.warn("[local-api] background session insights refresh failed:", error?.message || error);
          });
          swrFlags = { stale: true, refreshing: true };
        }
      }
    }
    if (!sessions) {
      // Streamed during the warm-up window — see readSessionSidecarRows().
      sessions = sessionsWarmupInFlight()
        ? await readSessionSidecarRows(path.join(path.dirname(qp), "session.queue.jsonl"))
        : (!refresh && awaitInflight && typeof awaitInflightSessionAnalytics === "function"
          ? await awaitInflightSessionAnalytics()
          : await buildSessionAnalytics({ force: refresh }));
    }
    applyQoderSessionUsageEstimates(sessions, await loadSessionQueueRows());
    for (const session of sessions) applyWallClockSpeed(session);
    const includeSessions = wantsCsv || ["1", "true"].includes(url.searchParams.get("include_sessions"));
    const result = summarizeSessions(sessions, { from, to, includeSessions, ...getTimeZoneContext(url) });
    if (wantsCsv) {
      const content = sessionsToCsv(result.sessions);
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", "attachment; filename=tokentracker-sessions.csv");
      res.end(content);
      return true;
    }
    json(res, { from, to, ...result, ...(swrFlags || {}) });
  } catch (error) {
    json(res, { available: false, error: error?.message || "Session analytics failed" }, 500);
  }
  return true;
}

module.exports = { handleSessionInsights };
