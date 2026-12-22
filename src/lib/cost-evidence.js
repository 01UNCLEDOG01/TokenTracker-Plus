'use strict';

/**
 * TT-OAI-V5 R3 W01-A: one row set for cost evidence, shared by both chains.
 *
 * Before this module the same queue answered two different questions:
 *
 *   - the dashboard priced the official supplement from the *folded* view
 *     (`readQueueData`: one row per hour bucket, a later append supersedes an
 *     earlier one);
 *   - the uploader re-read the *raw* lines (`loadCostEvidenceRows`).
 *
 * Codex rows are cumulative snapshots of one hour bucket — e.g. inside
 * 2026-12-11T15:00Z the same bucket appears 17 times, growing from 50,201 to
 * 32,661,846 tokens. Summing the raw lines therefore double counts usage and,
 * because the blended $/token is derived from that same sample, moves the
 * price. Measured on this machine 2026-12-21 (frozen queue, 5,389,242 bytes):
 *
 *   raw read      1,851 codex lines  -> 26,400,377,050 sample tokens
 *   folded read   1,547 codex rows   -> 23,930,758,714 sample tokens
 *                 (78 keys carried >1 line, 304 stale revisions,
 *                  2,469,618,336 tokens)
 *   official window price: $7,526.462662 (raw, $0.552588/M)
 *                       -> $7,464.688332 (folded, $0.548053/M)
 *                       Δ $61.774331 with nothing else changed.
 *
 * The TRAE double-count bucket (1,705 positive-token `trae` rows /
 * 8,228,522,074 tokens) changes usage totals, never the derived price: its
 * rows contributed $0.000000 to the $61.774331 difference.
 *
 * The contract here is deliberately small:
 *   - COST_EVIDENCE_SOURCES     which sources carry cost evidence at all
 *   - applyTraeDoubleCountGuard the one TRAE duplicate rule (moved out of
 *                               local-api.js so the uploader cannot silently do
 *                               without it)
 *   - readCostEvidenceRows      folded + guarded + whitelisted: what the price
 *                               is allowed to be derived from
 */

// Sources the cost estimator may read. `openai` is deliberately absent: those
// rows are the estimator's own output and must never feed back in as evidence.
const COST_EVIDENCE_SOURCES = Object.freeze(['codex', 'trae', 'trae-cn']);

function isCostEvidenceSource(row) {
  return COST_EVIDENCE_SOURCES.includes(String(row?.source || '').toLowerCase());
}

/**
 * TRAE double-count guard (owner ruling 2026-11-20, plan B).
 *
 * On one machine the legacy Trae (Work CN) local database and the Trae CN
 * API/local database cover the same sessions, so `trae` and `trae-cn` rows
 * count one consumption twice. A `trae` row is treated as a copy when a
 * `trae-cn` row exists for the same model inside that row's hour span
 * [H, H+1h) — compared case-insensitively, with the 30-minute tolerance the
 * collection cadence needs. `trae`-only hours are kept.
 *
 * Evidence that this rule drops copies and not distinct usage (2026-12-21,
 * folded queue: 1,705 positive-token rows dropped / 8,228,522,074 tokens):
 *   - 1,501 rows (88.04%) are bit-for-bit identical on input/output/cached/total
 *     to a `trae-cn` row in the same hour span;
 *   - 191 rows (11.20%) carry the same total/input/cached with only the output
 *     counter differing — the two collectors' revisions of the same bucket;
 *   - 13 rows (0.76%) are a different revision of the same bucket (total equal
 *     but input/cached split differs, or the `trae` side is a partial revision
 *     smaller than `trae-cn`). Dropping them can only lower usage, never
 *     invent it.
 * A further 789 zero-token `trae` rows sit in overlapping hours; they carry no
 * usage and are kept untouched by the `total_tokens > 0` guard below.
 */
function applyTraeDoubleCountGuard(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const traeCnHoursByModel = new Map(); // lower(model) -> Set(hourMs)
  for (const row of list) {
    if (String(row?.source || '').toLowerCase() !== 'trae-cn') continue;
    if (!(Number(row?.total_tokens) > 0)) continue;
    const key = String(row?.model || '').toLowerCase();
    const hourMs = Date.parse(row?.hour_start);
    if (!Number.isFinite(hourMs)) continue;
    if (!traeCnHoursByModel.has(key)) traeCnHoursByModel.set(key, new Set());
    traeCnHoursByModel.get(key).add(hourMs);
  }
  if (!traeCnHoursByModel.size) return list;
  return list.filter((row) => {
    if (String(row?.source || '').toLowerCase() !== 'trae') return true;
    if (!(Number(row?.total_tokens) > 0)) return true;
    const hours = traeCnHoursByModel.get(String(row?.model || '').toLowerCase());
    if (!hours) return true;
    const hourMs = Date.parse(row?.hour_start);
    if (!Number.isFinite(hourMs)) return true;
    return !(hours.has(hourMs) || hours.has(hourMs + 1_800_000));
  });
}

/**
 * The queue's folded rows, restricted to cost-evidence sources, TRAE copies
 * removed. `readQueueData` is required lazily: local-api requires this module
 * at load time, so a top-level require would be circular.
 */
let costEvidenceReader = null;

function getCostEvidenceReader(localApi) {
  if (costEvidenceReader) return costEvidenceReader;
  const { createAsyncQueueReader } = require('./async-queue-reader');
  costEvidenceReader = createAsyncQueueReader({
    label: 'costEvidenceRows',
    parseRow(row) {
      // W03-F: filter BEFORE keeping/parsing into the fold, so the uploader
      // never materialises the whole queue (all sources, all rows) in memory.
      if (!isCostEvidenceSource(row)) return null;
      const key = localApi.queueRowFoldKey(row);
      if (key === null) return null;
      return { key, row: localApi.normalizeQueueRow(row) };
    },
    resolve: localApi.resolveQueueRow,
  });
  return costEvidenceReader;
}

async function readCostEvidenceRows(queuePath) {
  // Lazy require: local-api requires this module at load time (circular).
  const localApi = require('./local-api');
  const reader = getCostEvidenceReader(localApi);
  const folded = await reader(queuePath);
  const scoped = folded.filter(isCostEvidenceSource);
  return applyTraeDoubleCountGuard(scoped);
}

module.exports = {
  COST_EVIDENCE_SOURCES,
  isCostEvidenceSource,
  applyTraeDoubleCountGuard,
  readCostEvidenceRows,
};