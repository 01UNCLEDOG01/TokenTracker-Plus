'use strict';

/**
 * TT-OAI-V2 W04: adapters that turn the official dashboard view and the local
 * ledger rows into the pure fusion engine's inputs.
 *
 * Local queue rows are hourly aggregates (`source`, `hour_start`, `total_tokens`).
 * They carry no session-level provenance today, so:
 *   - non-codex sources are `local_other_tools` (never part of the Codex
 *     account ledger);
 *   - codex rows without a verified provenance record stay `local_codex_unknown`
 *     and are therefore reported in the fusion upper bound, never assumed to be
 *     first-party official usage.
 * No model name or source label is ever used to promote a row to
 * `first_party_openai_bound`.
 */

const fs = require('fs');
const {
  LOCAL_COMPONENTS,
  computeFusion
} = require('./fusion');
const { PROVENANCE_CLASSES } = require('./provenance');

const PROVENANCE_TO_COMPONENT = Object.freeze({
  [PROVENANCE_CLASSES.FIRST_PARTY_BOUND]: LOCAL_COMPONENTS.FIRST_PARTY_BOUND,
  [PROVENANCE_CLASSES.FIRST_PARTY_UNBOUND]: LOCAL_COMPONENTS.FIRST_PARTY_UNBOUND,
  [PROVENANCE_CLASSES.THIRD_PARTY]: LOCAL_COMPONENTS.THIRD_PARTY,
  [PROVENANCE_CLASSES.LOCAL_PROXY_UNVERIFIED]: LOCAL_COMPONENTS.PROXY_UNVERIFIED,
  [PROVENANCE_CLASSES.OTHER_ACCOUNT]: LOCAL_COMPONENTS.OTHER_ACCOUNT,
  [PROVENANCE_CLASSES.UNKNOWN]: LOCAL_COMPONENTS.UNKNOWN
});

const ALLOWED_COMPONENTS = new Set(Object.values(LOCAL_COMPONENTS));

// Same fold key / skip list / supersede rule as the local queue reader
// helpers. Kept in sync by test/official-account-v2-w05-acceptance.test.js.
const QUEUE_SKIP_KINDS = new Set(['account_session_state', 'account_sync_watermark']);
const ESTIMATE_REPORTING_SOURCES = new Set(['cursor', 'antigravity']);

function localLedgerFoldKey(row) {
  if (row && row.kind && QUEUE_SKIP_KINDS.has(row.kind)) return null;
  return `${row.source || ''}|${row.model || ''}|${row.hour_start || ''}`;
}

function resolveLocalLedgerRow(existing, incoming) {
  const source = String(incoming && incoming.source || '').toLowerCase();
  if (!ESTIMATE_REPORTING_SOURCES.has(source)) return incoming;
  const retracted = source === 'antigravity' && incoming.usage_retracted === true
    && ['total_tokens', 'input_tokens', 'cached_input_tokens', 'cache_creation_input_tokens',
      'output_tokens', 'reasoning_output_tokens', 'billable_total_tokens', 'total_cost_usd']
      .every((field) => (Number(incoming[field]) || 0) === 0);
  if (!retracted && existing && (Number(existing.total_tokens) || 0) > 0 && (Number(incoming.total_tokens) || 0) === 0) {
    return existing;
  }
  return incoming;
}

/** Canonical last-wins fold over hourly ledger rows (never mutates input rows). */
function foldLocalLedgerRows(rows) {
  const folded = new Map();
  for (const raw of Array.isArray(rows) ? rows : []) {
    if (!raw || typeof raw !== 'object') continue;
    const key = localLedgerFoldKey(raw);
    if (key === null) continue;
    folded.set(key, folded.has(key) ? resolveLocalLedgerRow(folded.get(key), raw) : raw);
  }
  return Array.from(folded.values());
}

function componentForQueueRow(row) {
  if (row && typeof row.provenance_class === 'string' && PROVENANCE_TO_COMPONENT[row.provenance_class]) {
    return PROVENANCE_TO_COMPONENT[row.provenance_class];
  }
  if (String(row && row.source) === 'codex') return LOCAL_COMPONENTS.UNKNOWN;
  return LOCAL_COMPONENTS.OTHER_TOOLS;
}

/** Fold then aggregate hourly ledger rows into [{date, component, tokens}] using UTC date labels. */
function aggregateQueueRowsToFusionRows(rows) {
  const bucket = new Map();
  for (const row of foldLocalLedgerRows(rows)) {
    if (!row || typeof row !== 'object') continue;
    const hourStart = typeof row.hour_start === 'string' ? row.hour_start : '';
    const date = hourStart.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const raw = row.total_tokens;
    let tokens;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) tokens = BigInt(Math.trunc(raw));
    else if (typeof raw === 'string' && /^\d+$/.test(raw)) tokens = BigInt(raw);
    else continue;
    if (tokens <= 0n) continue;
    const component = componentForQueueRow(row);
    if (!ALLOWED_COMPONENTS.has(component)) continue;
    const key = `${date}\u0000${component}`;
    bucket.set(key, (bucket.get(key) || 0n) + tokens);
  }
  const out = [];
  for (const [key, tokens] of bucket.entries()) {
    const [date, component] = key.split('\u0000');
    out.push({ date, component, tokens: tokens.toString() });
  }
  out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.component < b.component ? -1 : 1));
  return out;
}

/**
 * Read-only reader over a local hourly ledger file. The path is always supplied
 * by the caller (the server entry wires the authorized local ledger path); this
 * module never discovers or writes any production ledger on its own.
 */
function readLocalLedgerFusionRows(filePath) {
  if (!filePath) return { rows: [], source: 'missing' };
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { rows: [], source: 'missing' };
    throw error;
  }
  let stat;
  let text;
  try {
    stat = fs.fstatSync(fd);
    text = fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch (_) {
      // Ignore malformed lines; the local ledger itself is not modified.
    }
  }
  return {
    rows: aggregateQueueRowsToFusionRows(rows),
    source: 'local_queue',
    signature: `${stat.mtimeMs}:${stat.size}`
  };
}

/**
 * Build a read-only rows provider for the sync service. Returns empty rows
 * when the file is missing; never throws for unreadable input.
 */
function createLocalLedgerFusionRowsProvider(filePath) {
  return function getLocalFusionRows() {
    try {
      const result = readLocalLedgerFusionRows(filePath);
      return result;
    } catch (_) {
      return { rows: [], source: 'error', signature: null };
    }
  };
}

/**
 * Convert the official dashboard `current` view into the fusion engine's
 * `official` input. `account_alias` must come from the ledger snapshot's
 * hashed identity, never from a GUI-supplied label.
 */
function buildOfficialFusionInput(view, { accountAlias = null } = {}) {
  if (!view || typeof view !== 'object') return null;
  const daily = Array.isArray(view.daily)
    ? view.daily
      .filter((b) => b && typeof b.date === 'string')
      .map((b) => ({ date: b.date, tokens: typeof b.tokens === 'string' ? b.tokens : String(b.tokens) }))
    : [];
  const coverage = view.coverage && typeof view.coverage === 'object' ? view.coverage : {};
  return {
    workspace_scope_key: view.workspace_scope_key || null,
    account_alias: accountAlias || null,
    trust_state: view.trust_state || null,
    timezone_status: view.official_timezone_status || 'unknown',
    // The official day boundary is only "verified" when the ledger explicitly
    // records a verified timezone contract. It is `unknown` in V1/V2 today.
    date_alignment: view.official_timezone_status === 'verified' ? 'verified' : 'unverified',
    daily,
    lifetime_tokens: view.summary && view.summary.lifetime_tokens !== undefined
      ? view.summary.lifetime_tokens
      : null,
    window_start: coverage.windowStart || null,
    window_end: coverage.windowEnd || null,
    // Coverage caveats from the official view. A window whose history is not
    // guaranteed (or that has missing days / a stale snapshot) must never
    // produce an exact fused total.
    history_window_guaranteed: coverage.historyWindowGuaranteed === true,
    missing_days_within_window: Number.isFinite(Number(coverage.missingDaysWithinWindow))
      ? Number(coverage.missingDaysWithinWindow)
      : null,
    stale: view.stale === true,
    revision: {
      pending_confirmation: Boolean(view.revision && view.revision.pending_confirmation)
    }
  };
}

function computeFusionPreview({ currentView, accountAlias = null, localRows = [], period = null } = {}) {
  const official = buildOfficialFusionInput(currentView, { accountAlias });
  return computeFusion({ official, localRows, period });
}

module.exports = {
  PROVENANCE_TO_COMPONENT,
  componentForQueueRow,
  foldLocalLedgerRows,
  aggregateQueueRowsToFusionRows,
  readLocalLedgerFusionRows,
  createLocalLedgerFusionRowsProvider,
  buildOfficialFusionInput,
  computeFusionPreview
};