"use strict";

/**
 * Canonical AStudio usage rows derived from session-sidecar rows.
 *
 * This module is shared by the local API (read-time display, including the
 * pre-upload fallback) and the cloud sync producer. Keeping one derivation
 * prevents the local dashboard and the cloud account view from drifting while
 * still sharing the same canonical token/date/model contract established by
 * P0-A:
 *   - canonical token split: input excludes cache reads; reasoning stays a
 *     subset of output and is never added to total_tokens;
 *   - dated rows come only from gateway/model-attributed usage buckets;
 *   - undated history is marked date_unknown and is never given a fake date;
 *   - unknown request coverage and partial costs are explicit flags, never
 *     guessed.
 */

function finiteNonNegative(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function astudioRowsFromSession(session, seen) {
  if (String(session?.source || "") !== "astudio") return [];
  // A sidecar rebuild can leave an older AStudio row alongside the fresh
  // one. Deduplicate by the session identity when it exists; never invent a
  // key from token counts, which would drop genuinely separate sessions.
  const identity = session?.session_hash || session?.id || session?.session_id;
  if (identity) {
    if (seen.has(identity)) return [];
    seen.add(identity);
  }
  const rows = [];
  const emitDated = ({ model, timestampMs, tokens, requestCount, requestCountKnown, costUsd, costPartial }) => {
    if (!Number.isFinite(timestampMs)) return;
    const hour = new Date(timestampMs);
    hour.setUTCMinutes(0, 0, 0);
    hour.setUTCSeconds(0, 0);
    const input = finiteNonNegative(tokens.input_tokens);
    const cached = finiteNonNegative(tokens.cached_input_tokens);
    const cacheCreate = finiteNonNegative(tokens.cache_creation_input_tokens);
    const output = finiteNonNegative(tokens.output_tokens);
    const reasoning = finiteNonNegative(tokens.reasoning_output_tokens);
    const total = input + cached + cacheCreate + output;
    if (!(total > 0)) return;
    rows.push({
      source: "astudio",
      model: String(model || "unknown"),
      hour_start: hour.toISOString(),
      total_tokens: total,
      cost_usd: Number(costUsd) || 0,
      input_tokens: input,
      cached_input_tokens: cached,
      cache_creation_input_tokens: cacheCreate,
      output_tokens: output,
      reasoning_output_tokens: reasoning,
      conversation_count: requestCountKnown ? Math.max(0, Number(requestCount) || 0) : 0,
      ...(requestCountKnown ? {} : { conversation_count_unknown: true }),
      ...(costPartial ? { cost_is_partial: true } : {}),
    });
  };
  if (Array.isArray(session?.usage_buckets)) {
    for (const bucket of session.usage_buckets) {
      const ts = Date.parse(bucket?.timestamp || "");
      emitDated({
        model: bucket?.model || "unknown",
        timestampMs: ts,
        tokens: bucket || {},
        requestCount: bucket?.request_count,
        requestCountKnown: bucket?.request_count_known === true,
        costUsd: bucket?.cost_usd,
        costPartial:
          session?.cost_is_partial === true ||
          bucket?.cost_is_partial === true ||
          String(bucket?.model || "unknown") === "unknown",
      });
    }
    // Undated history is not a date-range row. Emit it with no hour_start and
    // an explicit marker; only the all-time total paths opt into it.
    for (const entry of Array.isArray(session?.undated_usage) ? session.undated_usage : []) {
      const tokens = entry?.tokens && typeof entry.tokens === "object" ? entry.tokens : {};
      const tokenSplitUnknown =
        entry?.token_split_unknown === true || tokens?.token_split_unknown === true;
      const input = finiteNonNegative(tokens.input_tokens);
      const cached = finiteNonNegative(tokens.cached_input_tokens);
      const cacheCreate = finiteNonNegative(tokens.cache_creation_input_tokens);
      const output = finiteNonNegative(tokens.output_tokens);
      const reasoning = finiteNonNegative(tokens.reasoning_output_tokens);
      const splitTotal = input + cached + cacheCreate + output;
      // A total-only history entry has an unknown token split: keep its raw
      // total instead of inventing a split or dropping the row as zero.
      const total = tokenSplitUnknown
        ? finiteNonNegative(tokens.total_tokens)
        : splitTotal;
      if (!(total > 0)) continue;
      rows.push({
        source: "astudio",
        model: String(entry?.model || "unknown"),
        hour_start: null,
        date_unknown: true,
        date_quality: String(entry?.date_quality || "unknown"),
        token_split_unknown: tokenSplitUnknown,
        total_tokens: total,
        cost_usd: 0,
        input_tokens: tokenSplitUnknown ? 0 : input,
        cached_input_tokens: tokenSplitUnknown ? 0 : cached,
        cache_creation_input_tokens: tokenSplitUnknown ? 0 : cacheCreate,
        output_tokens: tokenSplitUnknown ? 0 : output,
        reasoning_output_tokens: tokenSplitUnknown ? 0 : reasoning,
        conversation_count: 0,
        conversation_count_unknown: true,
        cost_is_partial: true,
      });
    }
    return rows;
  }
  // Legacy fallback (pre-bucket sidecar rows) has no dated evidence and no
  // model evidence. Ended/started timestamps are lifecycle metadata, not
  // usage dates, so do not emit a fabricated daily row. The row stays in the
  // sidecar/session ledger for a future rebuild; date-range views omit it.
  return rows;
}

function astudioUsageRowsFromSessions(sessions) {
  const seen = new Set();
  const rows = [];
  for (const session of Array.isArray(sessions) ? sessions : []) {
    rows.push(...astudioRowsFromSession(session, seen));
  }
  return rows;
}

module.exports = {
  astudioRowsFromSession,
  astudioUsageRowsFromSessions,
};