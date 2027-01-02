'use strict';

/**
 * TT-OAI-V5: official-supplement -> upload-queue bridge.
 *
 * Lives under src/lib/sync (not src/lib/official-account) on purpose: the
 * official-account prototype is scan-gated to never touch queue/local-api/
 * pricing, and this bridge exists precisely to cross that boundary.
 *
 * Root cause fixed here: the OpenAI official ledger supplement (usage this
 * machine cannot see: cloud tasks, other devices on the same ChatGPT account)
 * was computed locally and rendered on the dashboard, but it never became a
 * cloud row. The uploader only drains queue.jsonl, so the account aggregate —
 * and every cloud view built on it (model grid, daily/heatmap endpoints,
 * leaderboard) — could never show an OpenAI entry at all.
 *
 * The row shape follows the same pattern as the AStudio bridge
 * (`astudio-cloud-sync.js`): one ordinary dated hourly row per source/model/
 * day, keyed by the cloud conflict key `hour_start|source|model`, carrying the
 * already-computed estimated model value in `total_cost_usd` so the cloud
 * reuses this machine's number instead of repricing an unpriced model name.
 *
 * Boundaries kept from `supplement-scope.js`:
 *   - no invented input/output/cache split: the official ledger only reports a
 *     daily total, so the whole amount rides as input tokens with the other
 *     split columns at zero;
 *   - the display name is exactly `OpenAI` (owner ruling 2026-12-20), never
 *     "官方补充";
 *   - nothing personal (workspace key, settlement config, account alias)
 *     enters the row.
 */

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const { buildCodexDailyCostIndex, estimateSupplementCost } = require('../official-account/supplement-cost');
const settlementRules = require('../official-account/settlement-rules');
// `buildLocalModelIndex` lives in the official-account settlement module; the
// `./settlement-cost` path this file used to require never existed, so every
// sync died with MODULE_NOT_FOUND before a single OpenAI supplement row could
// reach the upload queue (found 2026-12-21 while auditing the Windows device).
const { buildLocalModelIndex } = require('../official-account/settlement-cost');
const { computeRowCost, getModelPricing } = require('../pricing');

const SOURCE = 'openai';
const MODEL = 'OpenAI';
const STATE_VERSION = 2;

function round6(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 1e6) / 1e6 : 0;
}

/** Local day key for a row, matching `rowDayKey` in local-api.js. */
function rowDayKey(row, timeZoneContext) {
  const hs = row && row.hour_start;
  if (!hs) return '';
  const timeZone = timeZoneContext && timeZoneContext.timeZone;
  if (timeZone) {
    const dt = new Date(hs);
    if (Number.isFinite(dt.getTime())) {
      try {
        const parts = new Intl.DateTimeFormat('en-CA', {
          timeZone,
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        }).formatToParts(dt);
        const get = (type) => parts.find((p) => p.type === type)?.value || '';
        const key = `${get('year')}-${get('month')}-${get('day')}`;
        if (/^\d{4}-\d{2}-\d{2}$/.test(key)) return key;
      } catch {
        // fall through to the UTC slice below
      }
    }
  }
  return String(hs).slice(0, 10);
}

/**
 * Use the shared 50%-coverage TRAE fold contract rather than a hard-coded 0.5x
 * shortcut; when the local-api fold helper is unavailable we leave the cost as
 * measured (never invent a flat discount).
 */
function foldTraeRowCost(row, cost) {
  const source = String((row && row.source) || '').toLowerCase();
  if (source !== 'trae' && source !== 'trae-cn') return cost;
  try {
    const localApi = require('../local-api');
    if (typeof localApi.foldTraeRowCost === 'function') {
      return localApi.foldTraeRowCost(row, cost);
    }
  } catch {
    // fall through to un-discounted measured cost
  }
  return cost;
}

/**
 * Same plan the dashboard builds (`officialSupplementCostPlan` in
 * local-api.js), re-expressed against the exported libraries so the uploader
 * can price a supplement day without an HTTP round trip to the local server.
 */
function buildSupplementCostPlan({ supplementScope, rows, timeZoneContext } = {}) {
  if (!supplementScope) return null;
  const hasPositiveDays = supplementScope.days instanceof Map && supplementScope.days.size > 0;
  const hasOfficialDays = supplementScope.officialDays instanceof Map && supplementScope.officialDays.size > 0;
  if (!hasPositiveDays && !hasOfficialDays) return null;
  // Include operand-only official days (supplement=0) with a placeholder token
  // amount (1) only for rate estimation when needed so operand-only devices can
  // still carry a valid `official_rate_usd_per_million` when recomputing space cost.
  const pricingDays = hasPositiveDays ? supplementScope.days : new Map();
  const effectiveDays = new Map(pricingDays);
  if (hasOfficialDays) {
    for (const [day, official] of supplementScope.officialDays) {
      if (effectiveDays.has(day)) continue;
      if (official > 0n) effectiveDays.set(day, 1n);
    }
  }
  if (effectiveDays.size === 0) return null;
  const codexDaily = buildCodexDailyCostIndex(Array.isArray(rows) ? rows : [], {
    rowDayKey: (row) => rowDayKey(row, timeZoneContext),
    priceRow: (row) => foldTraeRowCost(row, computeRowCost(row)),
  });
  const scopeKey = supplementScope.workspace_scope_key || null;
  const rules = scopeKey ? settlementRules.listRules(scopeKey) : [];
  let settlement = null;
  if (rules.length) {
    settlement = {
      rules,
      priceFor: (model) => {
        const pricing = getModelPricing(model) || {};
        if (!pricing || !(Number(pricing.input) > 0 || Number(pricing.output) > 0)) return null;
        return {
          input: Number(pricing.input) || 0,
          output: Number(pricing.output) || 0,
          cache_read: Number(pricing.cache_read) || 0,
          cache_write: Number(pricing.cache_write) || 0,
          priority_multiplier: Number(pricing.priority_multiplier) || 1,
          source: 'pricing_engine',
        };
      },
      sampleIndex: buildLocalModelIndex(Array.isArray(rows) ? rows : [], {
        rowDayKey: (row) => rowDayKey(row, timeZoneContext),
        rowModel: (row) => row.model || row.model_id || null,
      }),
      workspaceTierIndex: (() => {
        const byDay = new Map();
        for (const row of Array.isArray(rows) ? rows : []) {
          if (!row || String(row.source || '').toLowerCase() !== 'codex') continue;
          const total = Number(row.total_tokens) || 0;
          if (!(total > 0)) continue;
          const day = rowDayKey(row, timeZoneContext);
          if (!day) continue;
          const model = row.model || row.model_id || null;
          const pricing = model ? getModelPricing(model) : null;
          if (!pricing) continue;
          const cost = Number(foldTraeRowCost(row, computeRowCost(row)));
          if (!(cost > 0)) continue;
          const input = Number(row.input_tokens) || 0;
          const cached = Number(row.cached_input_tokens) || 0;
          const output = Number(row.output_tokens) || 0;
          const cacheRate = input + cached > 0 ? cached / (input + cached) : 0;
          const outputShare = output / total;
          const unit = Number(pricing.input) / 1e6 * (1 - outputShare) * (1 - cacheRate)
            + Number(pricing.cache_read) / 1e6 * (1 - outputShare) * cacheRate
            + Number(pricing.output) / 1e6 * outputShare;
          if (!(unit > 0)) continue;
          const entry = byDay.get(day) || { observed: 0, standard: 0 };
          entry.observed += cost;
          entry.standard += unit * total;
          byDay.set(day, entry);
        }
        const out = new Map();
        for (const [day, entry] of byDay) {
          if (entry.standard > 0) out.set(day, { ratio: entry.observed / entry.standard });
        }
        return out;
      })(),
      workspaceRatios: (() => {
        let input = 0;
        let cached = 0;
        let output = 0;
        let tokens = 0;
        for (const row of Array.isArray(rows) ? rows : []) {
          if (!row || String(row.source || '').toLowerCase() !== 'codex') continue;
          const total = Number(row.total_tokens) || 0;
          if (!(total > 0)) continue;
          input += Number(row.input_tokens) || 0;
          cached += Number(row.cached_input_tokens) || 0;
          output += Number(row.output_tokens) || 0;
          tokens += total;
        }
        return tokens > 0 && input + cached > 0
          ? { cache_rate: cached / (input + cached), output_share: output / tokens }
          : null;
      })(),
    };
  }
  return estimateSupplementCost({
    days: effectiveDays,
    codexDaily,
    window: { from: supplementScope.from, to: supplementScope.to },
    settlement,
  });
}

/**
 * The OpenAI row a supplement day turns into.
 *
 * `meta` (P0 OpenAI double-count, 2026-12-21) carries the non-personal space
 * fingerprint (`spaceHash`, the ledger's observed_scope_hash) and the two
 * official-ledger operands for the day: the official day bucket and this
 * device's local overlap. The cloud uses them to recompute the supplement per
 * SPACE (official − Σ device overlaps) so two devices bound to the same space
 * can never both count the account-level official number. Omitting `meta`
 * keeps the legacy row shape (tests / callers that only need tokens + cost).
 */
function normalizeSpaceHash(value) {
  return typeof value === 'string' && /^[0-9a-f]{8,64}$/i.test(value.trim())
    ? value.trim().toLowerCase()
    : null;
}

function normalizeObservedAt(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value.trim());
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** W03-A metadata shared by active rows and operand rows. */
function officialMetaFields(meta, { state = 'active' } = {}) {
  const spaceHash = normalizeSpaceHash(meta && meta.spaceHash);
  if (!spaceHash) return {};
  const fields = { official_space_hash: spaceHash, official_record_state: state };
  if (state === 'tombstone') {
    // A tombstone revokes THIS DEVICE's record only and makes no official claim.
    // Carry a monotonic official_observed_at so newer tombstones defeat older
    // active rows in same-batch and cross-batch conflict resolution, and a later
    // re-bound active snapshot defeats the older tombstone.
    return {
      ...fields,
      official_day_tokens: null,
      official_overlap_tokens: null,
      official_rate_usd_per_million: null,
      official_observed_at: normalizeObservedAt(meta && meta.observedAt),
    };
  }
  const rate = Number(meta.ratePerMillion);
  return {
    ...fields,
    official_day_tokens: meta.officialDayTokens === null || meta.officialDayTokens === undefined
      ? null
      : Math.max(0, Math.trunc(Number(meta.officialDayTokens) || 0)),
    official_overlap_tokens: Math.max(0, Math.trunc(Number(meta.overlapTokens) || 0)),
    official_rate_usd_per_million: Number.isFinite(rate) && rate > 0 ? round6(rate) : null,
    official_observed_at: normalizeObservedAt(meta.observedAt),
  };
}

function buildOpenAiSupplementRow(day, tokens, costUsd, meta = null) {
  const total = Number(tokens) || 0;
  if (!(total > 0)) return null;
  const cost = Number(costUsd);
  return {
    source: SOURCE,
    model: MODEL,
    hour_start: `${day}T00:00:00.000Z`,
    // The official ledger reports one daily token total and no type split.
    // Putting that total under input_tokens used to make every account view
    // read "all ordinary input, cache/output/reasoning = 0" — a measured zero
    // and an input-only mix that the evidence never stated. The row therefore
    // carries the total only and marks the split as unknown
    // (token_split_unknown); aggregators must not price it as plain input.
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: total,
    billable_total_tokens: total,
    total_cost_usd: Number.isFinite(cost) && cost > 0 ? round6(cost) : 0,
    conversation_count: 0,
    token_split_unknown: true,
    ...officialMetaFields(meta, { state: 'active' }),
  };
}

function supplementMetaForDay(supplementScope, day, ratePerMillion = null) {
  const spaceHash = supplementScope && typeof supplementScope.observed_scope_hash === 'string'
    ? supplementScope.observed_scope_hash
    : null;
  if (!spaceHash) return null;
  const official = supplementScope.officialDays instanceof Map ? supplementScope.officialDays.get(day) : null;
  const overlap = supplementScope.overlapDays instanceof Map ? supplementScope.overlapDays.get(day) : null;
  return {
    spaceHash,
    officialDayTokens: official != null ? official : null,
    overlapTokens: overlap != null ? overlap : 0,
    ratePerMillion,
    observedAt: supplementScope.observed_at || null,
  };
}

/**
 * Zero-token operand row for a day whose supplement is 0 on THIS device but
 * whose local overlap is > 0 (P0 review finding 2026-12-21).
 *
 * The cloud recomputes the space supplement as `official − Σ device overlaps`.
 * Without this row a device that fully overlaps the official bucket uploads
 * nothing for the day, so a second device on the same space would be credited
 * `official − its own overlap` instead of `official − (both overlaps)`.
 */
function buildOpenAiOperandRow(day, meta) {
  if (!meta || typeof meta.spaceHash !== 'string' || !/^[0-9a-f]{8,64}$/i.test(meta.spaceHash.trim())) return null;
  const hasOfficial = meta.officialDayTokens !== null && meta.officialDayTokens !== undefined;
  const official = hasOfficial ? Math.max(0, Math.trunc(Number(meta.officialDayTokens) || 0)) : null;
  const overlap = Math.max(0, Math.trunc(Number(meta.overlapTokens) || 0));
  // Emit an active zero-token row for:
  //   1) explicit-0 official withdrawals (even when overlap is 0), and
  //   2) positive-official days fully covered by this device's overlap.
  const isExplicitZero = hasOfficial && official === 0;
  const isCoveredOperand = hasOfficial && official > 0 && overlap > 0;
  if (!isExplicitZero && !isCoveredOperand) return null;
  return {
    source: SOURCE,
    model: MODEL,
    hour_start: `${day}T00:00:00.000Z`,
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 0,
    billable_total_tokens: 0,
    total_cost_usd: 0,
    conversation_count: 0,
    ...officialMetaFields(meta, { state: 'active' }),
  };
}

/**
 * Round a day's blended estimate to a stable unit so tiny drift in the local
 * Codex sample cannot re-open the row on every sync.
 *
 * The digest that decides "already emitted" includes the rate and the cost.
 * Both were computed from a live local blend (`codex cost / codex tokens`),
 * which moves in the 4th–6th decimal every time a Codex row lands — so every
 * active day looked "changed" and was appended again on each sync (measured:
 * 82 identical 2026-12-24 rows, 1,232 rows / 1.125T raw tokens in queue.jsonl
 * against 47 real days). Rounding the rate to $0.001/M keeps the estimate
 * faithful (the drift seen was < $0.0001/M) while making the digest stable;
 * a real revision of the rate (≥ half a cent per million) still re-emits.
 */
function stablePricing(entry, tokens) {
  const rawRate = entry && entry.rate_per_million_usd != null ? Number(entry.rate_per_million_usd) : null;
  const rate = rawRate != null && Number.isFinite(rawRate) && rawRate > 0
    ? Math.round(rawRate * 1000) / 1000
    : null;
  if (!entry || entry.usd == null) return { cost: 0, rate };
  // A settlement-rule day prices each component from its own price card; its
  // cost is already deterministic given that day's rule and is left untouched.
  if (entry.method === 'settlement_model' || rate == null) {
    return { cost: entry.usd, rate };
  }
  return { cost: round6((Number(tokens) || 0) * rate / 1e6), rate };
}

/** Rows for every supplement day that carries tokens (+ zero-token operand rows). */
function buildOpenAiSupplementRows({ supplementScope, costPlan } = {}) {
  if (!supplementScope || !(supplementScope.days instanceof Map)) return [];
  const byDay = costPlan && costPlan.available && costPlan.by_day instanceof Map ? costPlan.by_day : new Map();
  const out = [];
  for (const [day, tokens] of supplementScope.days) {
    const entry = byDay.get(day);
    const { cost, rate } = stablePricing(entry, tokens);
    const row = buildOpenAiSupplementRow(day, tokens, cost, supplementMetaForDay(supplementScope, day, rate));
    if (row) out.push(row);
  }
  for (const day of new Set([...(supplementScope.officialDays || new Map()).keys(), ...(supplementScope.overlapDays || new Map()).keys()])) {
    if ((supplementScope.days.get(day) || 0n) > 0n) continue;
    const entry = byDay.get(day);
    const { rate } = stablePricing(entry, 0);
    const row = buildOpenAiOperandRow(day, supplementMetaForDay(supplementScope, day, rate));
    if (row) out.push(row);
  }
  out.sort((a, b) => (a.hour_start < b.hour_start ? -1 : 1));
  return out;
}

function rowDigest(row) {
  return crypto.createHash('sha256')
    .update(`${row.hour_start}|${row.total_tokens}|${row.total_cost_usd}|${row.official_space_hash || ''}|${row.official_day_tokens ?? ''}|${row.official_overlap_tokens ?? ''}|${row.official_rate_usd_per_million ?? ''}|${row.official_observed_at ?? ''}|${row.official_record_state || 'active'}`)
    .digest('hex');
}

function v1LegacyDigest(row) {
  return crypto.createHash('sha256')
    .update(`${row.hour_start}|${row.total_tokens}|${row.total_cost_usd}`)
    .digest('hex');
}

function v2BlankDigest(row) {
  return crypto.createHash('sha256')
    .update(`${row.hour_start}|${row.total_tokens}|${row.total_cost_usd}||||||active`)
    .digest('hex');
}

async function loadLatestLegacyOpenAiRows(queuePath) {
  const byDay = new Map();
  const { iterateQueueLines } = require('../upload-queue');
  let handle;
  try {
    handle = await fs.open(queuePath, 'r');
  } catch (err) {
    if (err && err.code === 'ENOENT') return byDay;
    throw err;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size === 0) return byDay;
    for await (const line of iterateQueueLines(handle, 0, st.size)) {
      if (!line.complete) continue;
      const text = line.bytes.toString('utf8');
      if (!text.includes('"openai"') || !text.trim()) continue;
      let rec;
      try { rec = JSON.parse(text); } catch { continue; }
      if (!rec || typeof rec !== 'object' || Object.hasOwn(rec, 'kind')) continue;
      if (String(rec.source || '').trim().toLowerCase() !== SOURCE) continue;
      if (normalizeSpaceHash(rec.official_space_hash)) continue;
      if (typeof rec.hour_start !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(rec.hour_start)) continue;
      byDay.set(rec.hour_start.slice(0, 10), rec);
    }
  } finally {
    await handle.close();
  }
  return byDay;
}

function resolveLegacyRetirementTokens({
  prev,
  row,
  legacyQueueRow,
  soleWorkspaceOnDevice,
  otherWorkspaceProof = null,
}) {
  if (!prev || !prev.legacy || prev.spaceHash) return null;
  if ((row && row.official_record_state) === 'tombstone') return null;
  if (!normalizeSpaceHash(row && row.official_space_hash)) return null;
  if (!normalizeObservedAt(row && row.official_observed_at)) return null;
  const rowTokens = Number(row.total_tokens);
  if (!Number.isSafeInteger(rowTokens) || rowTokens < 0) return null;
  const p1Match = prev.digest === v1LegacyDigest(row) || prev.digest === v2BlankDigest(row);
  // Path A: single-workspace device (P1, P2, P3 all apply).
  if (soleWorkspaceOnDevice === true) {
    if (p1Match) return rowTokens;
    if (legacyQueueRow) {
      const qTokens = Number(legacyQueueRow.total_tokens);
      const qMatchesDigest = prev.digest === v1LegacyDigest(legacyQueueRow) || prev.digest === v2BlankDigest(legacyQueueRow);
      if (qMatchesDigest && Number.isSafeInteger(qTokens) && qTokens >= 0) {
        if (rowTokens > 0 && qTokens === rowTokens) return qTokens;
        return qTokens;
      }
    }
    return null;
  }
  // Path B: multi-space device — strictly require ALL 4 proofs:
  //   1) positive token count (never retire 0-token rows across multi-space)
  //   2) exact P1 digest match (v1 or v2 blank-hash)
  //   3) otherWorkspaceProof.readable === true (all other workspaces cleanly read)
  //   4) no other workspace has official or supplement tokens equal to rowTokens on this day
  if (soleWorkspaceOnDevice === false) {
    if (!(rowTokens > 0)) return null;
    if (!p1Match) return null;
    if (!otherWorkspaceProof || otherWorkspaceProof.readable !== true) return null;
    const day = typeof row.hour_start === 'string' ? row.hour_start.slice(0, 10) : '';
    const collidingSet = otherWorkspaceProof.tokensByDay instanceof Map
      ? otherWorkspaceProof.tokensByDay.get(day)
      : null;
    if (collidingSet && collidingSet.has(rowTokens)) return null;
    return rowTokens;
  }
  return null;
}

function stateKeyFor(day, spaceHash) {
  const norm = normalizeSpaceHash(spaceHash) || '';
  return `${day}|${norm}`;
}

function nextMonotonicObservedAt(previousObservedAt, fallbackObservedAt = null) {
  const prevMs = previousObservedAt ? Date.parse(previousObservedAt) : NaN;
  const fallbackMs = fallbackObservedAt ? Date.parse(fallbackObservedAt) : NaN;
  const baseMs = Number.isFinite(fallbackMs) ? Math.max(Date.now(), fallbackMs) : Date.now();
  const nextMs = Number.isFinite(prevMs) ? Math.max(baseMs, prevMs + 1) : baseMs;
  return new Date(nextMs).toISOString();
}

async function readState(statePath) {
  try {
    const raw = JSON.parse(await fs.readFile(statePath, 'utf8'));
    const entries = {};
    const wasVersion = Number(raw && raw.version) || 1;
    const wasEntries = raw && typeof raw.entries === 'object' && raw.entries
      ? raw.entries
      : null;
    if (wasEntries) {
      for (const [key, entry] of Object.entries(wasEntries)) {
        if (!entry || typeof entry !== 'object' || typeof entry.digest !== 'string') continue;
        const [keyDay, keySpace] = key.split('|');
        const day = typeof entry.day === 'string' && entry.day ? entry.day : keyDay;
        const spaceHash = normalizeSpaceHash(entry.spaceHash != null ? entry.spaceHash : keySpace);
        if (!day) continue;
        entries[stateKeyFor(day, spaceHash)] = {
          ...entry,
          day,
          spaceHash,
          observedAt: normalizeObservedAt(entry.observedAt),
          legacy: !spaceHash,
        };
      }
      return { version: wasVersion, entries };
    }
    // Upgrade legacy v1 state (`days` keyed by day only, value string or object).
    const wasDays = raw && typeof raw.days === 'object' && raw.days ? raw.days : {};
    for (const [day, entry] of Object.entries(wasDays)) {
      if (typeof entry === 'string') {
        entries[stateKeyFor(day, null)] = {
          digest: entry,
          day,
          spaceHash: null,
          observedAt: null,
          officialRecordState: 'active',
          legacy: true,
        };
      } else if (entry && typeof entry === 'object' && typeof entry.digest === 'string') {
        const spaceHash = normalizeSpaceHash(entry.spaceHash);
        entries[stateKeyFor(day, spaceHash)] = {
          ...entry,
          day,
          spaceHash,
          observedAt: normalizeObservedAt(entry.observedAt),
          legacy: !spaceHash,
        };
      }
    }
    return { version: wasVersion, entries };
  }
  catch {
    return { version: STATE_VERSION, entries: {} };
  }
}

/** Last emitted operands for a (day, space), so tombstones stay strictly scoped. */
function stateEntryFor(row) {
  const day = row.hour_start.slice(0, 10);
  const spaceHash = normalizeSpaceHash(row.official_space_hash);
  return {
    digest: rowDigest(row),
    day,
    spaceHash,
    observedAt: normalizeObservedAt(row.official_observed_at),
    officialDayTokens: row.official_day_tokens ?? null,
    overlapTokens: row.official_overlap_tokens ?? null,
    officialRecordState: row.official_record_state || 'active',
  };
}

async function writeJsonAtomic(filePath, value) {
  const tmp = `${filePath}.${process.pid}.tmp`;
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await fs.rename(tmp, filePath);
}

async function appendQueueRecords(queuePath, records) {
  if (!records.length) return;
  await fs.mkdir(path.dirname(queuePath), { recursive: true });
  const payload = `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
  await fs.appendFile(queuePath, payload, 'utf8');
}

function tombstoneFor(day, meta = null) {
  const base = buildOpenAiSupplementRow(day, 0, 0) || {
    source: SOURCE,
    model: MODEL,
    hour_start: `${day}T00:00:00.000Z`,
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 0,
    billable_total_tokens: 0,
    total_cost_usd: 0,
    conversation_count: 0,
  };
  // W03-A: tombstone = this device's record revoked. No official bucket and no
  // overlap operands (its old values would resurrect a withdrawn day or zero
  // another device's still-valid day). Carries monotonic official_observed_at.
  return normalizeSpaceHash(meta && meta.spaceHash)
    ? { ...base, ...officialMetaFields({ spaceHash: meta.spaceHash, observedAt: meta.observedAt }, { state: 'tombstone' }) }
    : base;
}

/**
 * Land every changed supplement (day, space) into the upload queue.
 *
 * `(hour_start, source, model, official_space_hash)` is the cloud conflict key,
 * so switching workspaces on the same day keeps both rows distinct and emits a
 * monotonic tombstone for the departed workspace. When `explicitlyCleared` is
 * true (e.g. official account disabled or unbound), every previously active
 * entry emits a tombstone even when `supplementScope` is null.
 */
async function persistOpenAiSupplementCloudRows({
  queuePath,
  statePath,
  supplementScope,
  costPlan,
  explicitlyCleared = false,
  soleWorkspaceOnDevice = null,
  otherWorkspaceProof = null,
} = {}) {
  if (!queuePath || !statePath) throw new Error('queuePath and statePath are required');
  if (!supplementScope && !explicitlyCleared) {
    return { days: 0, appended: 0, unchanged: 0, removed: 0, unpriced: 0, tokens: 0, cost_usd: 0 };
  }
  const rows = supplementScope ? buildOpenAiSupplementRows({ supplementScope, costPlan }) : [];
  const previous = await readState(statePath);
  const hasLegacyEntries = soleWorkspaceOnDevice === true
    && Object.values(previous.entries).some((e) => e && e.legacy && !e.spaceHash);
  const legacyQueueRows = hasLegacyEntries ? await loadLatestLegacyOpenAiRows(queuePath) : new Map();
  const records = [];
  let appended = 0;
  let unchanged = 0;
  let removed = 0;
  let unpriced = 0;

  const nextEntries = {};
  const activeDaysWithSpace = new Set();
  const retiredLegacyDays = new Set();
  for (const row of rows) {
    const day = row.hour_start.slice(0, 10);
    const spaceHash = normalizeSpaceHash(row.official_space_hash);
    if (spaceHash) {
      activeDaysWithSpace.add(day);
      const legacyPrev = previous.entries[stateKeyFor(day, null)];
      const retireTokens = resolveLegacyRetirementTokens({
        prev: legacyPrev,
        row,
        legacyQueueRow: legacyQueueRows.get(day) || null,
        soleWorkspaceOnDevice,
        otherWorkspaceProof,
      });
      if (retireTokens !== null) {
        row.official_retire_legacy_tokens = retireTokens;
        retiredLegacyDays.add(day);
      }
    }
    const key = stateKeyFor(day, spaceHash);
    const digest = rowDigest(row);
    nextEntries[key] = stateEntryFor(row);
    if (row.total_tokens > 0 && row.total_cost_usd === 0) unpriced += 1;
    const prev = previous.entries[key];
    if (prev && prev.digest === digest && row.official_retire_legacy_tokens == null) {
      unchanged += 1;
      continue;
    }
    records.push(row);
    appended += 1;
  }
  for (const [key, prev] of Object.entries(previous.entries)) {
    if (Object.prototype.hasOwnProperty.call(nextEntries, key)) continue;
    const day = prev.day || key.split('|')[0];
    // Upgrading a legacy entry that had no spaceHash:
    //   - If a proven retirement token proof was attached to the space-scoped row,
    //     let the server retire the legacy blank-hash row cleanly.
    //   - Otherwise, if the same day now has a space-scoped row or this device holds
    //     multiple workspaces, KEEP the legacy entry intact without emitting an
    //     unproven tombstone (never destroy history or cross-retire another space).
    if (prev.legacy && !prev.spaceHash) {
      if (retiredLegacyDays.has(day)) {
        continue;
      }
      if (!explicitlyCleared && (activeDaysWithSpace.has(day) || soleWorkspaceOnDevice === false)) {
        nextEntries[key] = prev;
        continue;
      }
    }
    const observedAt = nextMonotonicObservedAt(
      prev.observedAt,
      supplementScope && supplementScope.observed_at ? supplementScope.observed_at : null,
    );
    const meta = prev.spaceHash
      ? { spaceHash: prev.spaceHash, observedAt }
      : null;
    records.push(tombstoneFor(day, meta));
    removed += 1;
  }

  if (records.length) await appendQueueRecords(queuePath, records);
  await writeJsonAtomic(statePath, {
    version: STATE_VERSION,
    updated_at: new Date().toISOString(),
    entries: nextEntries,
    // Keep a read-only day mirror for backward inspection by older tooling.
    days: Object.fromEntries(
      Object.values(nextEntries).map((entry) => [entry.day, entry]),
    ),
  });
  return {
    days: rows.length,
    appended,
    unchanged,
    removed,
    unpriced,
    tokens: rows.reduce((sum, row) => sum + (Number(row.total_tokens) || 0), 0),
    cost_usd: round6(rows.reduce((sum, row) => sum + (Number(row.total_cost_usd) || 0), 0)),
  };
}

/**
 * Read the rows the cost estimator needs (Codex evidence + TRAE folds).
 *
 * TT-OAI-V5 R3 W01-A: the uploader used to stream the RAW queue lines while
 * the dashboard priced from the folded view, so stale revisions of the same
 * hour bucket were summed twice here ($7,526.462662 vs $7,464.688332 on the
 * 24-day official window). Both chains now read the one shared evidence set
 * (`cost-evidence.readCostEvidenceRows`: folded + normalized, TRAE copies
 * removed, whitelist {codex, trae, trae-cn}).
 */
async function loadCostEvidenceRows(queuePath) {
  const { readCostEvidenceRows } = require('../cost-evidence');
  return readCostEvidenceRows(queuePath);
}

module.exports = {
  SOURCE,
  MODEL,
  buildOpenAiSupplementRow,
  buildOpenAiOperandRow,
  buildOpenAiSupplementRows,
  buildSupplementCostPlan,
  persistOpenAiSupplementCloudRows,
  loadCostEvidenceRows,
  rowDayKey,
};
