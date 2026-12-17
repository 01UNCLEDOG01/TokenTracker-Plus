"use strict";

/**
 * Auditable, dry-run-first reconciliation for historical AStudio cloud data.
 *
 * Scope is intentionally narrow: only rows with source === "astudio" are ever
 * planned. Other sources are counted as ignored and never enter a mutation
 * record. Missing / mismatched canonical buckets become ordinary queue upserts
 * (same ingest path as live sync); extra legacy AStudio model buckets become
 * zero-token tombstones; undated history is compared as a full snapshot. A
 * rollback record contains the exact pre-change rows so the same queue path can
 * restore them without touching unrelated ledgers.
 */

const crypto = require("node:crypto");
const { buildAstudioCloudSnapshot } = require("./astudio-cloud-sync");

const TOKEN_FIELDS = [
  "input_tokens",
  "cached_input_tokens",
  "cache_creation_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
  "total_tokens",
];

function normalizeHour(value) {
  const ms = Date.parse(String(value || ""));
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  d.setUTCMinutes(0, 0, 0);
  d.setUTCSeconds(0, 0);
  return d.toISOString();
}

function canonicalModel(value) {
  return String(value || "unknown").trim() || "unknown";
}

function datedKey(row) {
  return `${canonicalModel(row.model)}|${normalizeHour(row.hour_start)}`;
}

function normalizeCloudDated(rows, scope = {}) {
  const allowedDevice = scope.deviceId ? String(scope.deviceId) : null;
  const allowedUser = scope.userId ? String(scope.userId) : null;
  const fromMs = scope.from ? Date.parse(`${scope.from}T00:00:00Z`) : null;
  const toMs = scope.to ? Date.parse(`${scope.to}T23:59:59.999Z`) : null;
  const map = new Map();
  let otherSources = 0;
  let outOfScope = 0;
  let invalid = 0;
  for (const raw of Array.isArray(rows) ? rows : []) {
    if (!raw || typeof raw !== "object") continue;
    if (String(raw.source || "").toLowerCase() !== "astudio") {
      otherSources += 1;
      continue;
    }
    if (allowedUser && raw.user_id && String(raw.user_id) !== allowedUser) { outOfScope += 1; continue; }
    if (allowedDevice && raw.device_id && String(raw.device_id) !== allowedDevice) { outOfScope += 1; continue; }
    const hour = normalizeHour(raw.hour_start);
    if (!hour) { invalid += 1; continue; }
    if (fromMs !== null && Date.parse(hour) < Math.floor(fromMs / 3600000) * 3600000) { outOfScope += 1; continue; }
    if (toMs !== null && Date.parse(hour) > toMs) { outOfScope += 1; continue; }
    const row = {
      source: "astudio",
      model: canonicalModel(raw.model),
      hour_start: hour,
      ...Object.fromEntries(TOKEN_FIELDS.map((field) => [field, Math.max(0, Number(raw[field]) || 0)])),
      conversation_count: Math.max(0, Number(raw.conversation_count ?? raw.conversations) || 0),
      total_cost_usd: Math.max(0, Number(raw.total_cost_usd ?? raw.total_cost ?? raw.cost_usd) || 0),
      conversation_count_unknown: raw.conversation_count_unknown === true,
      cost_is_partial: raw.cost_is_partial === true,
    };
    map.set(datedKey(row), row);
  }
  return { map, otherSources, outOfScope, invalid };
}

function normalizeCloudUndated(rows, scope = {}) {
  const allowedDevice = scope.deviceId ? String(scope.deviceId) : null;
  const allowedUser = scope.userId ? String(scope.userId) : null;
  const map = new Map();
  let otherSources = 0;
  let outOfScope = 0;
  for (const raw of Array.isArray(rows) ? rows : []) {
    if (!raw || typeof raw !== "object") continue;
    if (raw.source && String(raw.source).toLowerCase() !== "astudio") { otherSources += 1; continue; }
    if (allowedUser && raw.user_id && String(raw.user_id) !== allowedUser) { outOfScope += 1; continue; }
    if (allowedDevice && raw.device_id && String(raw.device_id) !== allowedDevice) { outOfScope += 1; continue; }
    const model = canonicalModel(raw.model);
    const dateQuality = String(raw.date_quality || "unknown").trim() || "unknown";
    const tokenSplitUnknown = raw.token_split_unknown === true;
    const entry = {
      model,
      date_quality: dateQuality,
      token_split_unknown: tokenSplitUnknown,
      ...Object.fromEntries(TOKEN_FIELDS.map((field) => [field, Math.max(0, Number(raw[field]) || 0)])),
      conversation_count_unknown: true,
      cost_is_partial: true,
    };
    const key = `${model}|${dateQuality}|${tokenSplitUnknown ? "1" : "0"}`;
    const prev = map.get(key);
    if (prev) {
      for (const field of TOKEN_FIELDS) prev[field] += entry[field];
    } else {
      map.set(key, entry);
    }
  }
  return { map, otherSources, outOfScope };
}

function rowComparable(row) {
  return JSON.stringify({
    model: canonicalModel(row.model),
    hour_start: normalizeHour(row.hour_start),
    tokens: TOKEN_FIELDS.map((field) => Math.max(0, Number(row[field]) || 0)),
    conversation_count: Math.max(0, Number(row.conversation_count ?? row.conversations) || 0),
    conversation_count_unknown: row.conversation_count_unknown === true,
    cost_is_partial: row.cost_is_partial === true,
  });
}

function undatedComparable(entries) {
  return JSON.stringify([...entries].map((row) => ({
    model: canonicalModel(row.model),
    date_quality: String(row.date_quality || "unknown"),
    token_split_unknown: row.token_split_unknown === true,
    tokens: TOKEN_FIELDS.map((field) => Math.max(0, Number(row[field]) || 0)),
  })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
}

function sumRows(rows) {
  let tokens = 0;
  let cost = 0;
  let conversations = 0;
  for (const row of rows) {
    tokens += Math.max(0, Number(row.total_tokens) || 0);
    cost += Math.max(0, Number(row.total_cost_usd) || 0);
    conversations += Math.max(0, Number(row.conversation_count ?? row.conversations) || 0);
  }
  return { total_tokens: tokens, total_cost_usd: cost, conversation_count: conversations };
}

function tombstoneFor(key) {
  const splitAt = String(key).lastIndexOf("|");
  const model = splitAt >= 0 ? String(key).slice(0, splitAt) : "unknown";
  const hourStart = splitAt >= 0 ? String(key).slice(splitAt + 1) : "";
  return {
    source: "astudio",
    model,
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

function buildAstudioReconcilePlan({ sessions, cloudHourly = [], cloudUndated = [], scope = {} } = {}) {
  const snapshot = buildAstudioCloudSnapshot(sessions);
  const desiredDated = new Map(snapshot.datedRows.map((row) => [datedKey(row), row]));
  const cloudDated = normalizeCloudDated(cloudHourly, scope);
  const cloudUndatedNorm = normalizeCloudUndated(cloudUndated, scope);

  const missing = [];
  const changed = [];
  const matched = [];
  const queueRecords = [];
  const rollbackRecords = [];
  for (const [key, row] of desiredDated) {
    const prior = cloudDated.map.get(key);
    if (!prior) {
      missing.push({ key, row });
      queueRecords.push(row);
      rollbackRecords.push(tombstoneFor(key));
      continue;
    }
    if (rowComparable(row) !== rowComparable(prior)) {
      changed.push({ key, before: prior, after: row });
      queueRecords.push(row);
      rollbackRecords.push({ ...prior, source: "astudio" });
      continue;
    }
    matched.push(key);
  }
  const extra = [];
  for (const [key, prior] of cloudDated.map) {
    if (desiredDated.has(key)) continue;
    extra.push({ key, before: prior });
    queueRecords.push(tombstoneFor(key));
    rollbackRecords.push({ ...prior, source: "astudio" });
  }

  const desiredUndated = snapshot.undatedRows;
  const cloudUndatedEntries = Array.from(cloudUndatedNorm.map.values());
  const undatedChanged = undatedComparable(desiredUndated) !== undatedComparable(cloudUndatedEntries);
  if (undatedChanged) {
    queueRecords.push({
      kind: "astudio_undated",
      source: "astudio",
      generated_at: new Date().toISOString(),
      content_digest: snapshot.undatedDigest,
      snapshot: desiredUndated,
    });
  }

  const cloudDatedRowsAll = Array.from(cloudDated.map.values());
  const before = sumRows([...cloudDatedRowsAll, ...cloudUndatedEntries]);
  const after = sumRows([
    ...desiredDated.values(),
    ...desiredUndated,
  ]);
  const otherSourcesTouched = queueRecords.filter((record) => (
    String(record.source || "").toLowerCase() !== "astudio"
  )).length;
  if (otherSourcesTouched !== 0) {
    throw new Error("Reconcile invariant violated: non-AStudio mutation planned");
  }

  const runId = crypto.randomUUID();
  return {
    runId,
    createdAt: new Date().toISOString(),
    scope: {
      userId: scope.userId || null,
      deviceId: scope.deviceId || null,
      from: scope.from || null,
      to: scope.to || null,
    },
    summary: {
      desiredDatedRows: desiredDated.size,
      cloudDatedRows: cloudDated.map.size,
      missing: missing.length,
      changed: changed.length,
      extra: extra.length,
      matched: matched.length,
      undatedChanged,
      desiredUndatedRows: desiredUndated.length,
      cloudUndatedRows: cloudUndatedEntries.length,
      ignoredOtherSourceRows: cloudDated.otherSources + cloudUndatedNorm.otherSources,
      outOfScopeRows: cloudDated.outOfScope + cloudUndatedNorm.outOfScope,
      invalidRows: cloudDated.invalid,
      queueRecordsPlanned: queueRecords.length,
      otherSourcesTouched,
    },
    conservation: {
      before: { ...before, total_cost_usd: before.total_cost_usd.toFixed(6) },
      after: { ...after, total_cost_usd: after.total_cost_usd.toFixed(6) },
      delta: {
        total_tokens: after.total_tokens - before.total_tokens,
        total_cost_usd: (after.total_cost_usd - before.total_cost_usd).toFixed(6),
        conversation_count: after.conversation_count - before.conversation_count,
      },
    },
    details: {
      missing: missing.map((x) => x.key),
      changed: changed.map((x) => ({ key: x.key, before: x.before, after: x.after })),
      extra: extra.map((x) => ({ key: x.key, before: x.before })),
      undatedBefore: cloudUndatedEntries,
      undatedAfter: desiredUndated,
    },
    nextProducerState: {
      dated: snapshot.datedDigests,
      undatedDigest: snapshot.undatedDigest,
    },
    queueRecords,
    rollback: {
      note: "Append rollbackQueueRecords through the same queue/ingest path to restore pre-change cloud rows.",
      queueRecords: rollbackRecords,
      undated: {
        kind: "astudio_undated",
        source: "astudio",
        snapshot: cloudUndatedEntries,
      },
    },
  };
}

module.exports = {
  buildAstudioReconcilePlan,
  normalizeCloudDated,
  normalizeCloudUndated,
  tombstoneFor,
};