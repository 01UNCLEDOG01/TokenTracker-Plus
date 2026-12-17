"use strict";

/**
 * AStudio -> upload queue bridge.
 *
 * Root cause fixed here: AStudio conversations are read from their own SQLite
 * db and session sidecar, never from queue.jsonl. The local dashboard derived
 * their usage at read time, while the cloud uploader only drained queue.jsonl,
 * so AStudio could never reach the account aggregate.
 *
 * Dated canonical buckets are persisted as ordinary hourly queue rows (one
 * aggregate per source/model/hour, matching the cloud conflict key). Undated
 * history rides as an explicit full-snapshot control record so the cloud keeps
 * it separate from every date range and only opts it into all-time totals.
 * Only aggregates are stored: no session titles, transcripts, paths or raw
 * payloads ever enter the queue or cloud.
 */

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { astudioUsageRowsFromSessions } = require("./astudio-derived-rows");

const STATE_VERSION = 1;
const TOKEN_FIELDS = [
  "input_tokens",
  "cached_input_tokens",
  "cache_creation_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
  "total_tokens",
];

function nonNegativeInteger(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function datedKey(row) {
  return `${row.model}|${row.hour_start}`;
}

function undatedKey(row) {
  return `${row.model}|${row.date_quality}|${row.token_split_unknown ? "1" : "0"}`;
}

function rowDigest(value) {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function buildAstudioCloudSnapshot(sessions) {
  const derived = astudioUsageRowsFromSessions(sessions);
  const dated = new Map();
  const undated = new Map();

  for (const row of derived) {
    if (row.date_unknown === true || !row.hour_start) {
      const model = String(row.model || "unknown").trim() || "unknown";
      const dateQuality = String(row.date_quality || "unknown").trim() || "unknown";
      const tokenSplitUnknown = row.token_split_unknown === true;
      const entry = {
        model,
        date_quality: dateQuality,
        token_split_unknown: tokenSplitUnknown,
        input_tokens: tokenSplitUnknown ? 0 : nonNegativeInteger(row.input_tokens),
        cached_input_tokens: tokenSplitUnknown ? 0 : nonNegativeInteger(row.cached_input_tokens),
        cache_creation_input_tokens: tokenSplitUnknown ? 0 : nonNegativeInteger(row.cache_creation_input_tokens),
        output_tokens: tokenSplitUnknown ? 0 : nonNegativeInteger(row.output_tokens),
        reasoning_output_tokens: tokenSplitUnknown ? 0 : nonNegativeInteger(row.reasoning_output_tokens),
        total_tokens: nonNegativeInteger(row.total_tokens),
        conversation_count_unknown: true,
        cost_is_partial: true,
      };
      if (!(entry.total_tokens > 0)) continue;
      const key = undatedKey(entry);
      const prev = undated.get(key);
      if (prev) {
        for (const field of TOKEN_FIELDS) prev[field] += entry[field];
        prev.token_split_unknown = prev.token_split_unknown || entry.token_split_unknown;
        prev.conversation_count_unknown = true;
        prev.cost_is_partial = true;
      } else {
        undated.set(key, entry);
      }
      continue;
    }

    const hourMs = Date.parse(row.hour_start);
    if (!Number.isFinite(hourMs)) continue;
    const hour = new Date(hourMs);
    hour.setUTCMinutes(0, 0, 0);
    hour.setUTCSeconds(0, 0);
    const model = String(row.model || "unknown").trim() || "unknown";
    // Canonical total was already derived by astudio-derived-rows: reasoning
    // output is a subset of output and must never be added again here.
    const total = nonNegativeInteger(row.total_tokens);
    if (!(total > 0)) continue;
    const entry = {
      source: "astudio",
      model,
      hour_start: hour.toISOString(),
      input_tokens: nonNegativeInteger(row.input_tokens),
      cached_input_tokens: nonNegativeInteger(row.cached_input_tokens),
      cache_creation_input_tokens: nonNegativeInteger(row.cache_creation_input_tokens),
      output_tokens: nonNegativeInteger(row.output_tokens),
      reasoning_output_tokens: nonNegativeInteger(row.reasoning_output_tokens),
      total_tokens: total,
      billable_total_tokens: total,
      total_cost_usd: 0,
      conversation_count: nonNegativeInteger(row.conversation_count),
      conversation_count_unknown: row.conversation_count_unknown === true,
      cost_is_partial: row.cost_is_partial === true || model === "unknown",
    };
    const key = datedKey(entry);
    const prev = dated.get(key);
    if (prev) {
      for (const field of TOKEN_FIELDS) prev[field] += entry[field];
      prev.billable_total_tokens = prev.total_tokens;
      prev.conversation_count += entry.conversation_count;
      prev.conversation_count_unknown = prev.conversation_count_unknown || entry.conversation_count_unknown;
      prev.cost_is_partial = prev.cost_is_partial || entry.cost_is_partial;
    } else {
      dated.set(key, entry);
    }
  }

  const datedRows = Array.from(dated.values()).sort((a, b) => (
    a.hour_start.localeCompare(b.hour_start) || a.model.localeCompare(b.model)
  ));
  const undatedRows = Array.from(undated.values()).sort((a, b) => undatedKey(a).localeCompare(undatedKey(b)));
  return {
    datedRows,
    undatedRows,
    datedDigests: Object.fromEntries(datedRows.map((row) => [datedKey(row), rowDigest(row)])),
    undatedDigest: rowDigest(undatedRows),
  };
}

function tombstoneRowFor(key) {
  const splitAt = String(key).lastIndexOf("|");
  const model = splitAt >= 0 ? String(key).slice(0, splitAt) : "unknown";
  const hourStart = splitAt >= 0 ? String(key).slice(splitAt + 1) : "";
  return {
    source: "astudio",
    model: model || "unknown",
    hour_start: hourStart,
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 0,
    billable_total_tokens: 0,
    total_cost_usd: 0,
    conversation_count: 0,
    conversation_count_unknown: false,
    cost_is_partial: false,
    astudio_tombstone: true,
  };
}

async function readState(statePath) {
  try {
    const parsed = JSON.parse(await fs.readFile(statePath, "utf8"));
    if (parsed && parsed.version === STATE_VERSION && parsed.dated && typeof parsed.dated === "object") {
      return { version: STATE_VERSION, dated: parsed.dated, undatedDigest: parsed.undatedDigest ?? null };
    }
  } catch {
    // Missing or unreadable state is treated as a cold start: all canonical
    // rows are re-emitted idempotently, which also repairs a lost state file.
  }
  return { version: STATE_VERSION, dated: {}, undatedDigest: null };
}

async function writeState(statePath, state) {
  const dir = path.dirname(statePath);
  await fs.mkdir(dir, { recursive: true });
  const tmp = `${statePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(state, null, 2));
  await fs.rename(tmp, statePath);
}

async function appendQueueRecords(queuePath, records) {
  if (!records.length) return;
  await fs.mkdir(path.dirname(queuePath), { recursive: true });
  const payload = records.map((record) => JSON.stringify(record)).join("\n") + "\n";
  await fs.appendFile(queuePath, payload, "utf8");
}

async function persistAstudioCloudRows({ queuePath, statePath, home, sessions } = {}) {
  if (!queuePath || !statePath) throw new Error("queuePath and statePath are required");
  let sessionRows = sessions;
  if (!Array.isArray(sessionRows)) {
    const { readAstudioSessions } = require("./astudio-sessions");
    const entries = await readAstudioSessions({ home: home || os.homedir() });
    sessionRows = (Array.isArray(entries) ? entries : [])
      .map((entry) => entry && typeof entry === "object" && entry.row ? entry.row : entry)
      .filter((entry) => entry && typeof entry === "object");
  }

  const snapshot = buildAstudioCloudSnapshot(sessionRows);
  const previous = await readState(statePath);
  const records = [];
  let appendedDated = 0;
  let removedDated = 0;
  let appendedUndated = 0;

  for (const row of snapshot.datedRows) {
    const key = datedKey(row);
    if (previous.dated[key] !== snapshot.datedDigests[key]) {
      records.push(row);
      appendedDated += 1;
    }
  }
  for (const key of Object.keys(previous.dated)) {
    if (Object.prototype.hasOwnProperty.call(snapshot.datedDigests, key)) continue;
    records.push(tombstoneRowFor(key));
    removedDated += 1;
  }

  const hasPreviousUndated = previous.undatedDigest !== null;
  const hasUndatedNow = snapshot.undatedRows.length > 0;
  if (snapshot.undatedDigest !== previous.undatedDigest && (hasPreviousUndated || hasUndatedNow)) {
    records.push({
      kind: "astudio_undated",
      source: "astudio",
      generated_at: new Date().toISOString(),
      content_digest: snapshot.undatedDigest,
      snapshot: snapshot.undatedRows,
    });
    appendedUndated += 1;
  }

  if (records.length) await appendQueueRecords(queuePath, records);
  await writeState(statePath, {
    version: STATE_VERSION,
    updated_at: new Date().toISOString(),
    dated: snapshot.datedDigests,
    undatedDigest: snapshot.undatedDigest,
  });
  return {
    datedRows: snapshot.datedRows.length,
    undatedRows: snapshot.undatedRows.length,
    appended: records.length,
    appendedDated,
    removedDated,
    appendedUndated,
    datedDigests: snapshot.datedDigests,
    undatedDigest: snapshot.undatedDigest,
  };
}

module.exports = {
  buildAstudioCloudSnapshot,
  persistAstudioCloudRows,
};