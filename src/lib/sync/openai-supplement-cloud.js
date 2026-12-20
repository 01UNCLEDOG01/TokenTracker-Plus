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
const STATE_VERSION = 1;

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
 * Mirror of `foldTraeRowCost` in local-api.js: a TRAE row whose cache read was
 * measured is already billed at the cache rate by computeRowCost.
 */
function foldTraeRowCost(row, cost) {
  const source = String((row && row.source) || '').toLowerCase();
  if (source !== 'trae' && source !== 'trae-cn') return cost;
  const inputSide = (Number(row.input_tokens) || 0)
    + (Number(row.cached_input_tokens) || 0)
    + (Number(row.cache_creation_input_tokens) || 0);
  if (!(inputSide > 0)) return cost;
  if (Number(row.cache_observed_input_tokens) > 0) return cost;
  return cost * 0.5;
}

/**
 * Same plan the dashboard builds (`officialSupplementCostPlan` in
 * local-api.js), re-expressed against the exported libraries so the uploader
 * can price a supplement day without an HTTP round trip to the local server.
 */
function buildSupplementCostPlan({ supplementScope, rows, timeZoneContext } = {}) {
  if (!supplementScope || !(supplementScope.days instanceof Map) || supplementScope.days.size === 0) return null;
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
    days: supplementScope.days,
    codexDaily,
    window: { from: supplementScope.from, to: supplementScope.to },
    settlement,
  });
}

/** The OpenAI row a supplement day turns into. */
function buildOpenAiSupplementRow(day, tokens, costUsd) {
  const total = Number(tokens) || 0;
  if (!(total > 0)) return null;
  const cost = Number(costUsd);
  return {
    source: SOURCE,
    model: MODEL,
    hour_start: `${day}T00:00:00.000Z`,
    input_tokens: total,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: total,
    billable_total_tokens: total,
    total_cost_usd: Number.isFinite(cost) && cost > 0 ? round6(cost) : 0,
    conversation_count: 0,
  };
}

/** Rows for every supplement day that carries tokens. */
function buildOpenAiSupplementRows({ supplementScope, costPlan } = {}) {
  if (!supplementScope || !(supplementScope.days instanceof Map)) return [];
  const byDay = costPlan && costPlan.available && costPlan.by_day instanceof Map ? costPlan.by_day : new Map();
  const out = [];
  for (const [day, tokens] of supplementScope.days) {
    const entry = byDay.get(day);
    const cost = entry && entry.usd != null ? entry.usd : 0;
    const row = buildOpenAiSupplementRow(day, tokens, cost);
    if (row) out.push(row);
  }
  out.sort((a, b) => (a.hour_start < b.hour_start ? -1 : 1));
  return out;
}

function rowDigest(row) {
  return crypto.createHash('sha256')
    .update(`${row.hour_start}|${row.total_tokens}|${row.total_cost_usd}`)
    .digest('hex');
}

async function readState(statePath) {
  try {
    const raw = JSON.parse(await fs.readFile(statePath, 'utf8'));
    const days = raw && typeof raw.days === 'object' && raw.days ? raw.days : {};
    return { version: STATE_VERSION, days };
  }
  catch {
    return { version: STATE_VERSION, days: {} };
  }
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

function tombstoneFor(day) {
  return buildOpenAiSupplementRow(day, 0, 0) || {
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
}

/**
 * Land every changed supplement day into the upload queue.
 *
 * `hour_start|source|model` is the cloud conflict key, so a re-emitted day
 * overwrites the cloud row instead of adding a second copy; the state file
 * keeps that from happening on every sync. A day that disappears from the
 * supplement is re-emitted as a zero row (the cloud has no delete).
 */
async function persistOpenAiSupplementCloudRows({ queuePath, statePath, supplementScope, costPlan } = {}) {
  if (!queuePath || !statePath) throw new Error('queuePath and statePath are required');
  const rows = buildOpenAiSupplementRows({ supplementScope, costPlan });
  const previous = await readState(statePath);
  const records = [];
  const nextDigests = {};
  let appended = 0;
  let unchanged = 0;
  let removed = 0;
  let unpriced = 0;

  for (const row of rows) {
    const day = row.hour_start.slice(0, 10);
    const digest = rowDigest(row);
    nextDigests[day] = digest;
    if (row.total_cost_usd === 0) unpriced += 1;
    if (previous.days[day] === digest) {
      unchanged += 1;
      continue;
    }
    records.push(row);
    appended += 1;
  }
  for (const day of Object.keys(previous.days)) {
    if (Object.prototype.hasOwnProperty.call(nextDigests, day)) continue;
    records.push(tombstoneFor(day));
    removed += 1;
  }

  if (records.length) await appendQueueRecords(queuePath, records);
  await writeJsonAtomic(statePath, {
    version: STATE_VERSION,
    updated_at: new Date().toISOString(),
    days: nextDigests,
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
 * The estimator only looks at Codex rows and this machine's own daily cost
 * evidence, so the queue is filtered while streaming instead of materialised
 * whole: a 1 GB queue must not become a 1 GB object graph in the uploader.
 */
async function loadCostEvidenceRows(queuePath) {
  const { iterateQueueLines } = require('../upload-queue');
  const handle = await fs.open(queuePath, 'r');
  const out = [];
  try {
    const { size } = await handle.stat();
    for await (const line of iterateQueueLines(handle, 0, size)) {
      if (!line.complete) continue;
      let row;
      try {
        row = JSON.parse(line.bytes.toString('utf8'));
      } catch {
        continue;
      }
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      const source = String(row.source || '').toLowerCase();
      if (source !== 'codex' && source !== 'trae' && source !== 'trae-cn') continue;
      out.push(row);
    }
  } finally {
    await handle.close();
  }
  return out;
}

module.exports = {
  SOURCE,
  MODEL,
  buildOpenAiSupplementRow,
  buildOpenAiSupplementRows,
  buildSupplementCostPlan,
  persistOpenAiSupplementCloudRows,
  loadCostEvidenceRows,
  rowDayKey,
};
