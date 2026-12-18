'use strict';

/**
 * TT-OAI-V2 W04/W07/W08: adapters that turn the official dashboard view and
 * the local ledger rows into the pure fusion engine's inputs.
 *
 * Queue rows are hourly aggregates (`source`, `hour_start`, `total_tokens`).
 * They are never trusted to self-report provenance: any `provenance_class` or
 * similar field on a queue row is ignored. Attribution comes only from the
 * trusted, immutable provenance stores (SessionProvenanceStore joined with
 * ProvenanceUsageStore):
 *   - non-codex sources are `local_other_tools`;
 *   - codex tokens covered by verified provenance events are split into their
 *     attributed components, capped by the queue total for that UTC date;
 *   - remaining codex tokens stay `local_codex_unknown` and therefore in the
 *     fusion range upper bound.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const {
  LOCAL_COMPONENTS,
  computeFusion,
  computeFusionSet
} = require('./fusion');
const { PROVENANCE_CLASSES } = require('./provenance');
const { aggregateTrustedProvenanceUsage } = require('./provenance-usage');
const { NonOverlapProofStore, resolveNonOverlapProofs } = require('./non-overlap-proof');
const { EvidenceObjectStore, trustedNowDate } = require('./non-overlap-evidence');
const { readTextFileNoFollow } = require('./append-only-store');

const PROVENANCE_TO_COMPONENT = Object.freeze({
  [PROVENANCE_CLASSES.FIRST_PARTY_BOUND]: LOCAL_COMPONENTS.FIRST_PARTY_BOUND,
  [PROVENANCE_CLASSES.FIRST_PARTY_UNBOUND]: LOCAL_COMPONENTS.FIRST_PARTY_UNBOUND,
  [PROVENANCE_CLASSES.THIRD_PARTY]: LOCAL_COMPONENTS.THIRD_PARTY,
  [PROVENANCE_CLASSES.LOCAL_PROXY]: LOCAL_COMPONENTS.PROXY_UNVERIFIED,
  [PROVENANCE_CLASSES.OTHER_ACCOUNT]: LOCAL_COMPONENTS.OTHER_ACCOUNT,
  [PROVENANCE_CLASSES.UNKNOWN]: LOCAL_COMPONENTS.UNKNOWN
});

const ALLOWED_COMPONENTS = new Set(Object.values(LOCAL_COMPONENTS));
const ATTRIBUTED_COMPONENTS = new Set(Object.values(LOCAL_COMPONENTS).filter((component) => component !== LOCAL_COMPONENTS.OTHER_TOOLS));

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

/**
 * Queue rows cannot attest their own provenance. This helper intentionally
 * ignores any row-provided provenance field and only separates source families.
 */
function componentForQueueRow(row) {
  if (String(row && row.source || '') === 'codex') return LOCAL_COMPONENTS.UNKNOWN;
  return LOCAL_COMPONENTS.OTHER_TOOLS;
}

function parseTokenAmount(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return BigInt(Math.trunc(raw));
  if (typeof raw === 'string' && /^\d+$/.test(raw)) return BigInt(raw);
  return 0n;
}

function normalizeAttributedRows(attributedRows) {
  const byDate = new Map();
  if (!Array.isArray(attributedRows)) return byDate;
  for (const row of attributedRows) {
    if (!row || typeof row !== 'object') continue;
    const date = typeof row.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.date) ? row.date : null;
    const component = typeof row.component === 'string' && ATTRIBUTED_COMPONENTS.has(row.component) ? row.component : null;
    if (!date || !component) continue;
    const tokens = parseTokenAmount(row.tokens);
    if (tokens <= 0n) continue;
    const proof = row.non_overlap_proof && typeof row.non_overlap_proof === 'object' && !Array.isArray(row.non_overlap_proof)
      ? row.non_overlap_proof
      : null;
    const proofKey = proof && typeof proof.proof_id === 'string' ? proof.proof_id : '';
    if (!byDate.has(date)) byDate.set(date, new Map());
    const components = byDate.get(date);
    const key = `${component}\u0000${proofKey}`;
    if (!components.has(key)) components.set(key, { component, tokens: 0n, proof });
    const entry = components.get(key);
    entry.tokens += tokens;
  }
  return byDate;
}

/**
 * Fold then aggregate hourly ledger rows into [{date, component, tokens}] using
 * UTC date labels. Trusted attributedRows (derived from immutable provenance
 * stores) are reconciled against each date's codex queue total; attribution is
 * ignored for a date when it exceeds the recorded codex usage (safe residual
 * stays unknown instead of inventing attributed tokens).
 */
function aggregateQueueRowsToFusionRows(rows, { attributedRows = [], observations = null, otherToolProofs = null } = {}) {
  const folded = foldLocalLedgerRows(rows);
  const nonCodexByDate = new Map();
  const codexByDate = new Map();
  for (const row of folded) {
    if (!row || typeof row !== 'object') continue;
    const hourStart = typeof row.hour_start === 'string' ? row.hour_start : '';
    const date = hourStart.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const tokens = parseTokenAmount(row.total_tokens);
    if (tokens <= 0n) continue;
    const source = String(row.source || '');
    if (source === 'codex') {
      codexByDate.set(date, (codexByDate.get(date) || 0n) + tokens);
    } else {
      if (!nonCodexByDate.has(date)) nonCodexByDate.set(date, { total: 0n, bySource: new Map() });
      const group = nonCodexByDate.get(date);
      group.total += tokens;
      group.bySource.set(source, (group.bySource.get(source) || 0n) + tokens);
    }
    // Any non_overlap_proof field on a queue row is deliberately ignored.
  }

  const attributedByDate = normalizeAttributedRows(attributedRows);
  const bucket = new Map();
  const add = (date, component, tokens, extra = null) => {
    if (tokens <= 0n || !ALLOWED_COMPONENTS.has(component)) return;
    const proof = extra && extra.non_overlap_proof ? extra.non_overlap_proof : null;
    const source = extra && typeof extra.source === 'string' ? extra.source : '';
    const key = `${date}\u0000${component}\u0000${proof ? proof.proof_id : ''}\u0000${source}`;
    if (!bucket.has(key)) bucket.set(key, { tokens: 0n, proof, source });
    bucket.get(key).tokens += tokens;
  };
  let attributionExceeded = 0;
  let attributedAppliedTokens = 0n;

  const hasOtherToolProofs = otherToolProofs && otherToolProofs.size > 0;
  for (const [date, group] of nonCodexByDate.entries()) {
    if (!hasOtherToolProofs) {
      add(date, LOCAL_COMPONENTS.OTHER_TOOLS, group.total);
      continue;
    }
    let unprovenTotal = 0n;
    for (const [source, tokens] of group.bySource.entries()) {
      const proof = otherToolProofs.get(source) || null;
      if (proof) add(date, LOCAL_COMPONENTS.OTHER_TOOLS, tokens, { source, non_overlap_proof: proof });
      else unprovenTotal += tokens;
    }
    if (unprovenTotal > 0n) add(date, LOCAL_COMPONENTS.OTHER_TOOLS, unprovenTotal);
  }
  for (const [date, queueCodexTokens] of codexByDate.entries()) {
    const components = attributedByDate.get(date);
    if (!components || components.size === 0) {
      add(date, LOCAL_COMPONENTS.UNKNOWN, queueCodexTokens);
      continue;
    }
    let attributedTotal = 0n;
    for (const entry of components.values()) attributedTotal += entry.tokens;
    if (attributedTotal > queueCodexTokens) {
      attributionExceeded += 1;
      // Never credit more attributed tokens than the local ledger actually has.
      add(date, LOCAL_COMPONENTS.UNKNOWN, queueCodexTokens);
      continue;
    }
    for (const entry of components.values()) {
      const extra = entry.proof ? { non_overlap_proof: entry.proof } : null;
      add(date, entry.component, entry.tokens, extra);
      attributedAppliedTokens += entry.tokens;
    }
    add(date, LOCAL_COMPONENTS.UNKNOWN, queueCodexTokens - attributedTotal);
  }
  // Dates with attributed events but no matching codex queue row are ignored;
  // the ledger of record stays the source of totals.
  if (observations && typeof observations === 'object') {
    observations.attribution_exceeded_dates = attributionExceeded;
    observations.attributed_applied_tokens = attributedAppliedTokens.toString();
  }

  const out = [];
  for (const [key, entry] of bucket.entries()) {
    const [date, component] = key.split('\u0000');
    const row = { date, component, tokens: entry.tokens.toString() };
    if (entry.proof) row.non_overlap_proof = entry.proof;
    if (entry.source) row.source = entry.source;
    out.push(row);
  }
  out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1
    : a.component < b.component ? -1 : a.component > b.component ? 1
      : String(a.source || '') < String(b.source || '') ? -1 : String(a.source || '') > String(b.source || '') ? 1
        : String(a.non_overlap_proof && a.non_overlap_proof.proof_id || '') < String(b.non_overlap_proof && b.non_overlap_proof.proof_id || '') ? -1
          : String(a.non_overlap_proof && a.non_overlap_proof.proof_id || '') > String(b.non_overlap_proof && b.non_overlap_proof.proof_id || '') ? 1 : 0));
  return out;
}

function canonicalJsonForSignature(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJsonForSignature).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.filter((k) => value[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJsonForSignature(value[k])}`).join(',')}}`;
}

function storeFileSignature(stores) {
  const parts = [];
  for (const store of stores) {
    if (!store || typeof store.filePath !== 'string' || !store.filePath) {
      parts.push('none');
      continue;
    }
    const text = readTextFileNoFollow(store.filePath);
    parts.push(text === null ? 'missing' : `${text.length}:${crypto.createHash('sha256').update(text, 'utf8').digest('hex')}`);
  }
  return parts.join('|');
}

/**
 * Read-only reader over a local hourly ledger file. The path is always supplied
 * by the caller (the server entry wires the authorized local ledger path); this
 * module never discovers or writes any production ledger on its own.
 *
 * When provenance stores/dir are provided, immutable provenance usage is joined
 * before aggregation. Cache signatures use content hashes (not mtime/size), so
 * equal-length rewrites and atomic replacements invalidate stale entries.
 */
function readLocalLedgerFusionRows(filePath, options = {}) {
  if (!filePath) return { rows: [], source: 'missing', signature: 'missing' };
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { rows: [], source: 'missing', signature: 'missing' };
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

  let provenanceStore = options.provenanceStore || null;
  let usageStore = options.usageStore || null;
  if (options.provenanceDir && (!provenanceStore || !usageStore)) {
    const { SessionProvenanceStore } = require('./provenance-store');
    const { ProvenanceUsageStore } = require('./provenance-usage');
    if (!provenanceStore) provenanceStore = new SessionProvenanceStore({ dataDir: options.provenanceDir });
    if (!usageStore) usageStore = new ProvenanceUsageStore({ dataDir: options.provenanceDir });
  }
  let proofStore = options.proofStore || null;
  if (!proofStore && (options.proofDir || options.provenanceDir)) {
    proofStore = new NonOverlapProofStore({ dataDir: options.proofDir || options.provenanceDir });
  }
  let evidenceStore = options.evidenceStore || null;
  if (!evidenceStore && proofStore && (options.evidenceDir || options.proofDir || options.provenanceDir)) {
    evidenceStore = new EvidenceObjectStore({ dataDir: options.evidenceDir || options.proofDir || options.provenanceDir });
  }
  const evaluatedNow = trustedNowDate(options.now);
  if (!evaluatedNow) throw new Error('trusted_now_invalid');
  let attributedRows = [];
  let attributionStats = null;
  let proofResolution = null;
  let resolvedByProvenanceId = null;
  let resolvedOtherToolProofs = null;
  if (proofStore) {
    proofResolution = resolveNonOverlapProofs({
      proofStore,
      provenanceStore,
      official: options.official || null,
      now: evaluatedNow,
      evidenceStore,
      evidenceAdapters: options.evidenceAdapters || null
    });
    resolvedByProvenanceId = proofResolution.byProvenanceId;
    resolvedOtherToolProofs = proofResolution.byOtherToolSource;
  }
  if (provenanceStore && usageStore) {
    const aggregated = aggregateTrustedProvenanceUsage({
      provenanceStore,
      usageStore,
      officialAccountAlias: options.officialAccountAlias || null,
      proofsByProvenanceId: resolvedByProvenanceId
    });
    attributedRows = aggregated.rows;
    attributionStats = aggregated.stats;
  }
  const observations = {};
  const fusionRows = aggregateQueueRowsToFusionRows(rows, {
    attributedRows,
    observations,
    otherToolProofs: resolvedOtherToolProofs
  });
  const queueHash = crypto.createHash('sha256').update(text, 'utf8').digest('hex');
  const provenanceSignature = storeFileSignature([provenanceStore, usageStore, proofStore]);
  const aliasPart = options.officialAccountAlias ? String(options.officialAccountAlias) : '';
  const officialContextPart = options.official
    ? crypto.createHash('sha256').update(canonicalJsonForSignature(options.official), 'utf8').digest('hex').slice(0, 16)
    : 'none';
  // W09: proof applicability depends on the trusted evaluation time, not only
  // on file contents. When proof material exists, bind the cache signature to
  // the exact trusted instant so crossing valid_until (or collected_at) forces
  // a fresh resolver pass even if every store file is unchanged.
  const proofText = proofStore && typeof proofStore.filePath === 'string'
    ? readTextFileNoFollow(proofStore.filePath)
    : null;
  const hasProofMaterial = Boolean(proofText && proofText.trim());
  const evidenceSignature = hasProofMaterial && evidenceStore && typeof evidenceStore.signature === 'function'
    ? evidenceStore.signature()
    : 'none';
  const timePart = hasProofMaterial ? `|now:${evaluatedNow.toISOString()}` : '';
  const signature = `queue:${stat.size}:${queueHash}|prov:${provenanceSignature}|alias:${aliasPart}|official:${officialContextPart}|evidence:${evidenceSignature}${timePart}`;
  return {
    rows: fusionRows,
    source: 'local_queue',
    signature,
    attribution: attributionStats,
    attribution_observations: observations,
    evaluated_at: evaluatedNow.toISOString(),
    proof_resolution: proofResolution ? {
      stats: proofResolution.stats,
      rejections: proofResolution.rejections
    } : null
  };
}

/**
 * Build a read-only rows provider for the sync service. Returns empty rows
 * when the file is missing; never throws for unreadable input.
 */
function createLocalLedgerFusionRowsProvider(filePath, baseOptions = {}) {
  return function getLocalFusionRows(callOptions = {}) {
    try {
      const { officialAccountAlias: _ignoredAlias, ...rest } = callOptions || {};
      return readLocalLedgerFusionRows(filePath, {
        ...baseOptions,
        ...rest,
        officialAccountAlias: callOptions && callOptions.officialAccountAlias
          ? callOptions.officialAccountAlias
          : baseOptions.officialAccountAlias,
        official: (callOptions && callOptions.official) || baseOptions.official || null,
        now: (callOptions && callOptions.now) || baseOptions.now || null
      });
    } catch (_) {
      return { rows: [], source: 'error', signature: null };
    }
  };
}

function normalizeCoverageGuarantee(value) {
  if (value === true) return true;
  if (value === false) return false;
  return null;
}

function normalizeCoverageMissingDays(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
  return null;
}

/**
 * Convert the official dashboard `current` view into the fusion engine's
 * `official` input. `account_alias` must come from the ledger snapshot's
 * hashed identity, never from a GUI-supplied label.
 */
function buildOfficialFusionInput(view, { accountAlias = null, workspaceAlias = null, capturedAt = null } = {}) {
  if (!view || typeof view !== 'object') return null;
  const daily = Array.isArray(view.daily)
    ? view.daily
      .filter((b) => b && typeof b.date === 'string')
      .map((b) => ({ date: b.date, tokens: typeof b.tokens === 'string' ? b.tokens : String(b.tokens) }))
    : [];
  const coverage = view.coverage && typeof view.coverage === 'object' ? view.coverage : {};
  const coverageGuarantee = coverage.historyWindowGuaranteed;
  const missingDays = coverage.missingDaysWithinWindow;
  return {
    workspace_scope_key: view.workspace_scope_key || null,
    workspace_alias: workspaceAlias
      || (view.workspace_alias || (view.identity && view.identity.workspace_alias) || null),
    observed_scope_hash: (view.observed_scope_hash || (view.identity && view.identity.observed_scope_hash) || null),
    captured_at: capturedAt || view.captured_at || view.recorded_at || null,
    account_alias: accountAlias || null,
    plan_type: (view.account && typeof view.account.plan_type === 'string' && view.account.plan_type)
      || (typeof view.plan_type === 'string' && view.plan_type ? view.plan_type : null),
    identity_stability: (view.identity && typeof view.identity.identity_stability === 'string' && view.identity.identity_stability)
      || (typeof view.identity_stability === 'string' ? view.identity_stability : null),
    merge_blocked_reason: (view.identity && typeof view.identity.merge_blocked_reason === 'string' && view.identity.merge_blocked_reason)
      || (typeof view.merge_blocked_reason === 'string' && view.merge_blocked_reason ? view.merge_blocked_reason : null),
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
    // Missing coverage metadata is passed through as null (fail-closed) so the
    // engine cannot mistake absence for a clean window.
    history_window_guaranteed: normalizeCoverageGuarantee(coverageGuarantee),
    missing_days_within_window: normalizeCoverageMissingDays(missingDays),
    stale: view.stale === true,
    revision: {
      pending_confirmation: Boolean(view.revision && view.revision.pending_confirmation)
    }
  };
}

function computeFusionPreview({ currentView, accountAlias = null, localRows = [], period = null, now = null, workspaceAlias = null, capturedAt = null } = {}) {
  const official = buildOfficialFusionInput(currentView, { accountAlias, workspaceAlias, capturedAt });
  return computeFusion({ official, localRows, period, now });
}

function computeFusionSetPreview({ currentViews = [], accountAlias = null, localRows = [], localRowsByWorkspace = null, period = null, now = null, workspaceAlias = null, capturedAt = null } = {}) {
  const officials = (Array.isArray(currentViews) ? currentViews : []).map((view) => buildOfficialFusionInput(view, { accountAlias, workspaceAlias, capturedAt }));
  return computeFusionSet({ officials, localRows, localRowsByWorkspace, period, now });
}

module.exports = {
  PROVENANCE_TO_COMPONENT,
  canonicalJsonForSignature,
  componentForQueueRow,
  foldLocalLedgerRows,
  aggregateQueueRowsToFusionRows,
  readLocalLedgerFusionRows,
  createLocalLedgerFusionRowsProvider,
  buildOfficialFusionInput,
  computeFusionPreview,
  computeFusionSetPreview
};