"use strict";

const { validRange, projectUsage, makeOverview } = require("./overview");

async function handleOverview({
  req, res, url, json, hasAllowedLoopbackOrigin, getTimeZoneContext, rowDayKey, rowHour,
  signature, readRows, revision, priceInfo, reportsCost, priceRow, displayModel, readSupplement,
  readConfirmations = null,
}) {
  const send = (payload, status) => {
    json(res, payload, status);
    return true;
  };
  if (req.method !== "GET") return send({ error: "Method Not Allowed" }, 405);
  if (!hasAllowedLoopbackOrigin(req.headers || {}) || req.headers?.["sec-fetch-site"] === "cross-site") {
    return send({ error: "Local dashboard required" }, 403);
  }
  const query = new URL(url);
  const params = query.searchParams;
  const from = params.get("from");
  const to = params.get("to");
  if (!validRange(from, to)) return send({ error: "Expected 1–31 calendar days" }, 400);
  if (params.has("account") || params.has("include_account_level") ||
      (params.has("scope") && params.get("scope") !== "personal")) {
    return send({ error: "Local personal usage only" }, 400);
  }
  params.set("scope", "personal");
  const timeZoneContext = getTimeZoneContext(query);
  // Owner-confirmed funding is read per request so a confirmation applies to
  // the next overview immediately; a failed read degrades to no confirmations.
  let confirmations = null;
  try {
    const read = typeof readConfirmations === "function" ? readConfirmations : () => readConfirmations;
    confirmations = read() || null;
  } catch { confirmations = null; }
  // A sync or a price refresh can finish while the projection yields.
  // Retry once, then let the user retry without displaying a mixed result.
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = signature();
    const priceRevision = revision();
    try {
      const { rows, scope, excludedSources } = await readRows(query);
      const entries = await projectUsage({
        rows, from, to, dayFor: (row) => rowDayKey(row, timeZoneContext),
        hourFor: (row) => rowHour(row, timeZoneContext),
        priceInfo, reportsCost, priceRow, displayModel, confirmations,
      });
      const extra = readSupplement({ rows, scope, timeZoneContext, from, to });
      if (priceRevision !== revision() || before !== signature()) continue;
      return send(makeOverview({ from, to, entries, ...extra, excludedSources, revision: priceRevision,
        skippedRows: entries.skippedRows }));
    } catch (error) {
      if (before !== signature()) continue;
      // Do not expose file paths, account metadata or rejected queue contents.
      return send({ error: "Usage snapshot unavailable" }, 503);
    }
  }
  return send({ error: "Usage changed while reading" }, 503);
}

module.exports = { handleOverview };
