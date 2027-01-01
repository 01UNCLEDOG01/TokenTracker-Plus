// Public pricing API. Replaces the hard-coded MODEL_PRICING table that used
// to live in src/lib/local-api.js. Keeps the same synchronous shape so all
// existing callers (computeRowCost, /functions/* handlers, tests) work
// unchanged after `await ensurePricingLoaded()` is awaited once at startup.

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const curatedOverrides = require("./curated-overrides.json");
const {
  lookupPricing,
  buildLitellmPerMillionMap,
} = require("./matcher");
const { loadLitellmData } = require("./litellm-fetcher");

const ZERO_PRICING = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
const PI_SUBSCRIPTION_SOURCES = new Set([
  "pi-github-copilot",
  "pi-copilot",
  "prime-agent-github-copilot",
  "prime-agent-copilot",
]);
// LM Studio's server logs describe inference served by the local developer
// server (including LM Link). Secure Cloud usage has a separate billing path
// and is not present in these logs.
const LOCAL_INFERENCE_SOURCES = new Set(["lmstudio"]);
// OpenAI long-context pricing depends on a single request's raw input,
// including cached tokens, never a session/day aggregate. Astra supports
// a larger context window; only observed request subsets receive the premium.
const OPENAI_LONG_CONTEXT_INPUT_THRESHOLD = 272_000;
// grok/cline persist an exact server-reported cost; qoder (international) has no
// token counts at all, so its cost is derived from the credits the app charged at
// the published plan rate - pricing tokens here would invent a conversion.
const SOURCES_WITH_AUTHORITATIVE_COST = new Set(["grok", "cline", "qoder"]);
// Exposed so read-time report builders (usage-model-breakdown's cost_source
// label) classify a source the same way computeRowCost prices it. A second
// hand-written list here drifts the moment one side gains a source.
function hasAuthoritativeRowCost(source, model) {
  const normalizedSource = String(source || "").toLowerCase();
  if (normalizedSource === "cursor") return /^grok-bot-/i.test(String(model || ""));
  return SOURCES_WITH_AUTHORITATIVE_COST.has(normalizedSource);
}

// Qoder international bills in credits and records no token counts, so the
// token figures on its rows are money divided by this reference model's
// blended rate. Pricing those derived rows at any other model's rates makes
// the card's parts stop adding up to the credits the plan charged, and a
// label no price table knows (e.g. "Qwen3.8-Flash（积分）") shows no cost at
// all - only its DeepSeek sibling priced, because that one accidentally
// fuzzy-matches a real model id. The marker is the suffix the intl labeler
// adds to every credits row.
const QODER_INTL_CREDIT_REFERENCE_MODEL = "qwen3.8-flash";
const QODER_INTL_CREDIT_LABEL_MARKER = "（积分）";

const SEED_SNAPSHOT_PATH = path.resolve(__dirname, "seed-snapshot.json");
const DEEPSEEK_TIME_PRICED_MODELS = [
  "deepseek-v4-flash",
  "deepseek-v4.1-flash",
  "deepseek-flash",
  "deepseek-v4-pro",
];
// Sync seed load. Done at require-time so callers that haven't awaited
// ensurePricingLoaded() (e.g. tests, vite mock startup, edge functions) still
// get LiteLLM-backed pricing instead of all-zero. ensurePricingLoaded() will
// later upgrade this to fresh disk cache or upstream data.
function loadSeedSync() {
  try {
    const raw = fs.readFileSync(SEED_SNAPSHOT_PATH, "utf8");
    const parsed = JSON.parse(raw);
    delete parsed._meta;
    return parsed;
  } catch (e) {
    return {};
  }
}

const seedRaw = loadSeedSync();

const MAX_POSITIVE_CACHE_ENTRIES = 4096;

const state = {
  loaded: false,
  loadingPromise: null,
  revision: 0,
  litellmRawMap: seedRaw, // raw per-token; field shape from LiteLLM JSON
  litellmPerMillionMap: buildLitellmPerMillionMap(seedRaw), // USD/MTok
  source: Object.keys(seedRaw).length ? "seed-snapshot:sync" : null,
  // negativeCache prevents re-walking the LiteLLM map for models we've already
  // determined are unknown; positiveCache avoids repeating normalizers, regexes,
  // and full-catalog scans for known models on every queue row. Both clear on reload.
  negativeCache: new Set(),
  positiveCache: new Map(),
};

function defaultCachePath() {
  return path.join(os.homedir(), ".tokentracker", "cache", "pricing.json");
}

async function ensurePricingLoaded(opts = {}) {
  if (state.loaded) return state;
  if (state.loadingPromise) return state.loadingPromise;

  state.loadingPromise = (async () => {
    try {
      const cachePath = opts.cachePath || defaultCachePath();
      const { data, source } = await loadLitellmData({ ...opts, cachePath });
      state.litellmRawMap = data || {};
      state.litellmPerMillionMap = buildLitellmPerMillionMap(state.litellmRawMap);
      state.source = source;
      state.loaded = true;
      state.revision += 1;
      state.negativeCache.clear();
      state.positiveCache.clear();
      return state;
    } finally {
      state.loadingPromise = null;
    }
  })();

  return state.loadingPromise;
}

// For tests: drop loaded state so a fresh call can re-load. Seeds with the
// bundled snapshot so getModelPricing() still works without ensurePricingLoaded.
function resetPricingForTests() {
  state.loaded = false;
  state.loadingPromise = null;
  state.litellmRawMap = seedRaw;
  state.litellmPerMillionMap = buildLitellmPerMillionMap(seedRaw);
  state.source = Object.keys(seedRaw).length ? "seed-snapshot:sync" : null;
  state.revision += 1;
  state.negativeCache.clear();
  state.positiveCache.clear();
}

function getPricingRevision() {
  return state.revision;
}

function resolveLookupSource(opts) {
  if (typeof opts === "string") return opts.trim().toLowerCase();
  if (opts && typeof opts.source === "string") return opts.source.trim().toLowerCase();
  return null;
}

function cachePositiveLookup(cacheKey, result) {
  const entry = {
    hit: true,
    source: result.source,
    value: result.value,
  };
  if (state.positiveCache.has(cacheKey)) {
    state.positiveCache.delete(cacheKey);
  } else if (state.positiveCache.size >= MAX_POSITIVE_CACHE_ENTRIES) {
    state.positiveCache.delete(state.positiveCache.keys().next().value);
  }
  state.positiveCache.set(cacheKey, entry);
  return entry;
}

function touchPositiveLookup(cacheKey) {
  const entry = state.positiveCache.get(cacheKey);
  if (!entry) return null;
  state.positiveCache.delete(cacheKey);
  state.positiveCache.set(cacheKey, entry);
  return entry;
}

function getModelPricing(model, opts = {}) {
  if (!model) return ZERO_PRICING;
  const lookupSource = resolveLookupSource(opts);
  const cacheKey = lookupSource ? `${lookupSource}\0${model}` : model;
  if (state.negativeCache.has(cacheKey)) return ZERO_PRICING;

  let cached = touchPositiveLookup(cacheKey);
  if (!cached) {
    const result = lookupPricing(model, {
      curated: curatedOverrides,
      litellm: state.litellmPerMillionMap,
      source: lookupSource,
    });
    if (!result.hit) {
      state.negativeCache.add(cacheKey);
      return ZERO_PRICING;
    }
    cached = cachePositiveLookup(cacheKey, result);
  }

  // Return a shallow copy so callers mutating the object cannot poison cache.
  return { ...cached.value };
}

// Callers hit this once per queue row, and a miss walks the whole LiteLLM map,
// so results are memoized per pricing revision. Copies go out so a caller that
// mutates its object cannot poison the cache.
const pricingInfoCache = { revision: -1, entries: new Map() };

// Preserve matcher provenance: a known zero rate is free, a missing model is
// unpriced. Both return zero dollars, but they mean different things in the UI.
// Display rule for dated prices: a badge with no explicit day shows the step in
// force today (the current list price); a historical record passes its own day
// (`opts.day`) so the detail shows the rate the record was billed at — both go
// through the same curated dated_pricing schedule as pricing itself.
function getModelPricingInfo(model, opts = {}) {
  const source = typeof opts === "string" ? opts : opts.source;
  const sourceKey = typeof source === "string" ? source.toLowerCase() : null;
  const explicitDay = opts && typeof opts === "object" ? (opts.day ?? opts.pricing_day) : null;
  const displayDay = typeof explicitDay === "string" && /^\d{4}-\d{2}-\d{2}$/.test(explicitDay)
    ? explicitDay
    : localDayKey(Date.now());
  if (pricingInfoCache.revision !== state.revision) {
    pricingInfoCache.revision = state.revision;
    pricingInfoCache.entries.clear();
  }
  const cacheKey = `${sourceKey || ""}\0${model || ""}\0${displayDay}`;
  let info = pricingInfoCache.entries.get(cacheKey);
  if (!info) {
    info = computeModelPricingInfo(model, opts, sourceKey, displayDay);
    pricingInfoCache.entries.set(cacheKey, info);
  }
  return { ...info };
}

function computeModelPricingInfo(model, opts, sourceKey, displayDay) {
  if (LOCAL_INFERENCE_SOURCES.has(sourceKey) || PI_SUBSCRIPTION_SOURCES.has(sourceKey)) {
    return { status: "free", source: LOCAL_INFERENCE_SOURCES.has(sourceKey) ? "local_inference" : "subscription", ...ZERO_PRICING };
  }
  const positiveKey = model ? (sourceKey ? `${sourceKey}\0${model}` : model) : "";
  let result = positiveKey ? touchPositiveLookup(positiveKey) : null;
  if (!result) {
    result = lookupPricing(model, {
      curated: curatedOverrides,
      litellm: state.litellmPerMillionMap,
      source: sourceKey,
    });
    if (result.hit && positiveKey) {
      cachePositiveLookup(positiveKey, result);
    }
  }
  // A credits-derived Qoder row is priced at the reference rate its tokens
  // were derived from (see getRowPricing), so the panel must not call that
  // model unpriced.
  if (sourceKey === "qoder") {
    const reference = getModelPricing(QODER_INTL_CREDIT_REFERENCE_MODEL);
    if (reference && (reference.input || reference.output)) {
      result = { hit: true, source: "curated:qoder-intl-reference", value: reference };
    }
  }
  const baseRates = result.hit && result.source === "curated:qoder-intl-reference"
    ? result.value
    : getModelPricing(model, opts);
  const rates = applyDatedPricing(baseRates, { day: displayDay });
  return {
    status: !result.hit ? "unpriced" : [rates.input, rates.output, rates.cache_read, rates.cache_write]
      .some((value) => Number(value) > 0) ? "priced" : "free",
    source: result.hit ? result.source : null,
    input: Number(rates.input) || 0,
    output: Number(rates.output) || 0,
    cache_read: Number(rates.cache_read) || 0,
    cache_write: Number(rates.cache_write) || 0,
    ...(Number.isFinite(Number(rates.priority_multiplier)) && Number(rates.priority_multiplier) > 1
      ? { priority_multiplier: Number(rates.priority_multiplier) } : {}),
    ...(Number.isFinite(Number(rates.ultrafast_multiplier)) && Number(rates.ultrafast_multiplier) > 1
      ? { ultrafast_multiplier: Number(rates.ultrafast_multiplier) } : {}),
    ...(Number.isFinite(Number(rates.ultrafast_regular_multiplier)) && Number(rates.ultrafast_regular_multiplier) > 1
      ? { ultrafast_regular_multiplier: Number(rates.ultrafast_regular_multiplier) } : {}),
    ...(typeof rates.ultrafast_promotion_ends_at === "string" && rates.ultrafast_promotion_ends_at
      ? { ultrafast_promotion_ends_at: rates.ultrafast_promotion_ends_at } : {}),
  };
}

function isDeepSeekTimePricedModel(model) {
  // Trae CN dash-underscores the ids (`deepseek_v4_pro`); normalize the
  // separator before matching so those rows reach the time-of-use discount.
  // Display-style names ("DeepSeek V4 Pro (Thinking)") still never match.
  const lower = String(model || "").toLowerCase().replace(/_/g, "-");
  return DEEPSEEK_TIME_PRICED_MODELS.some((name) => lower.includes(name));
}

// From 00:00 Beijing time on 2026-08-23 — this instant — DeepSeek bills whole
// Beijing weekends off-peak, peak hours included.
// https://api-docs.deepseek.com/quick_start/pricing/
//
// Known, deliberate gap: the same page says peak hours are "Monday through
// Friday, excluding Chinese public holidays", and that holidays are off-peak in
// full. No holiday calendar is consulted here, so a weekday holiday is billed at
// peak during 09:00-12:00 / 14:00-18:00 Beijing (overstated), and a make-up
// workday falling on a weekend is billed off-peak (understated). Not handled on
// purpose: it is the one part of the rule that needs an externally maintained,
// annually changing table, and it touches only a handful of days a year. If it
// is ever added, add a maintained data file — do not inline a guessed list.
const DEEPSEEK_WEEKEND_OFF_PEAK_FROM_MS = Date.UTC(2026, 7, 22, 16, 0, 0);

// The weekend is bounded in Beijing time, so it runs 16:00Z Friday to 16:00Z
// Sunday. Shifting the instant by +08:00 before reading the weekday is what puts
// both of those edges in the right place; getUTCDay() on the raw instant marks a
// different 48 hours. China has had no daylight saving since 1991, so the fixed
// offset is exact.
function isBeijingWeekendOffPeak(timestamp) {
  if (timestamp < DEEPSEEK_WEEKEND_OFF_PEAK_FROM_MS) return false;
  const beijingDay = new Date(timestamp + 8 * 60 * 60 * 1000).getUTCDay();
  return beijingDay === 0 || beijingDay === 6;
}

function isDeepSeekOffPeak(row) {
  if (row?.pricing_tier === "off_peak") return true;
  if (row?.pricing_tier === "peak") return false;
  const timestamp = Date.parse(String(row?.hour_start || ""));
  if (!Number.isFinite(timestamp)) return false;
  if (isBeijingWeekendOffPeak(timestamp)) return true;
  const hour = new Date(timestamp).getUTCHours();
  return !((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
}

// ── Date-effective list prices ──────────────────────────────────────────────
// A curated entry may carry `dated_pricing`: steps whose `effective_from`
// calendar date changes the listed rate (Gemini 3.8 Flash doubles on
// 2027-01-01 — https://ai.google.dev/gemini-api/docs/pricing). Keeping the
// schedule on the curated entry means the same matcher resolves it as every
// other price, it wins over LiteLLM (a stale LiteLLM table cannot hold the old
// number), and both the local ledger and the cloud copies read one schedule.
// The step is chosen from the record's OWN local calendar day — the same day
// the UI buckets rows by — never the render date, so re-querying a December
// row in January keeps December's rate. Google publishes only the dates
// ("through December 31, 2026" / "starting January 1, 2027") without a
// timezone; the product rule is the record's local day, matching the day
// bucket the dashboards and the cloud day wires already use.
function localDayKey(ms) {
  const date = new Date(ms);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

// The usage day of a row in the host's local calendar (the same calendar the
// row's day bucket uses). Unlike rowTimeMs there is no "now" fallback: a row
// with no usable timestamp keeps the base (pre-change) price instead of being
// repriced by the day it happens to be re-read.
function datedRowDay(row) {
  for (const key of ROW_TIME_KEYS) {
    const value = row?.[key];
    if (value == null || value === "") continue;
    if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
    const ms = typeof value === "number"
      ? (value < 1e12 ? value * 1000 : value)
      : Date.parse(value);
    if (Number.isFinite(ms)) return localDayKey(ms);
  }
  return "";
}

function applyDatedPricing(pricing, row) {
  const steps = pricing && Array.isArray(pricing.dated_pricing) ? pricing.dated_pricing : null;
  if (!steps || !steps.length) return pricing;
  const day = datedRowDay(row);
  if (!day) return pricing;
  let step = null;
  for (const candidate of steps) {
    const from = String(candidate?.effective_from || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || day < from) continue;
    if (!step || from >= String(step.effective_from)) step = candidate;
  }
  if (!step) return pricing;
  const out = {
    ...pricing,
    input: Number(step.input),
    output: Number(step.output),
    cache_read: Number(step.cache_read),
    cache_write: Number(step.cache_write ?? 0),
  };
  if (step.cache_storage_per_mtok_hour != null) {
    out.cache_storage_per_mtok_hour = Number(step.cache_storage_per_mtok_hour);
  }
  return out;
}

function getRowPricing(row) {
  const pricing = applyDatedPricing(getModelPricing(row?.model, { source: row?.source }), row);
  // Every Qoder international row is credits-derived: the edition records no
  // token counts, so the figures on its rows are money divided by the
  // reference model's blended rate. Price them at that rate whatever router
  // name the row carries, or a label no price table knows shows no cost.
  if (String(row?.source || "").toLowerCase() === "qoder") {
    const reference = getModelPricing(QODER_INTL_CREDIT_REFERENCE_MODEL);
    if (reference && (reference.input || reference.output)) return reference;
  }
  // AStudio uses iFlytek MaaS fixed prices and does not inherit DeepSeek public API
  // time-based discounts.
  if (["acode", "astudio"].includes(String(row?.source || "").toLowerCase())) return pricing;
  if (!isDeepSeekTimePricedModel(row?.model) || !isDeepSeekOffPeak(row)) return pricing;
  return {
    ...pricing,
    input: (pricing.input || 0) * 0.5,
    output: (pricing.output || 0) * 0.5,
    cache_read: (pricing.cache_read || 0) * 0.5,
    cache_write: (pricing.cache_write || 0) * 0.5,
  };
}

// Rows are priced at the rate in force when the request happened. Queue
// buckets carry hour_start; session readers carry created_at / timestamp.
// Numeric seconds are widened to milliseconds (Trae stores created_at in
// seconds). Rows with no usable stamp fall back to render time, which only
// makes a difference in the months around a dated promotion boundary.
const ROW_TIME_KEYS = ["hour_start", "timestamp", "created_at", "day", "date"];
function rowTimeMs(row) {
  for (const key of ROW_TIME_KEYS) {
    const value = row?.[key];
    if (value == null || value === "") continue;
    const ms = typeof value === "number"
      ? (value < 1e12 ? value * 1000 : value)
      : Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return Date.now();
}

// Same formula and Codex/every-code reasoning-folding rule as the previous
// computeRowCost in src/lib/local-api.js. Moved here so vite mock + local
// server share one source of truth.
function computeRowCost(row) {
  if (LOCAL_INFERENCE_SOURCES.has(String(row?.source || "").toLowerCase())) return 0;
  // Pi can route a turn through a subscription-backed Copilot provider. Pi's
  // usage record reports a zero marginal cost for those turns; do not
  // reinterpret the Claude model name as an Anthropic API bill.
  if (PI_SUBSCRIPTION_SOURCES.has(String(row?.source || "").toLowerCase())) return 0;
  // Some providers (currently Grok) persist an exact server-reported cost on
  // the usage bucket. Prefer it when positive; zero remains the legacy
  // "unreported" sentinel and falls through to model pricing.
  const reportedCost = Number(row?.total_cost_usd);
  if (
    hasAuthoritativeRowCost(row?.source, row?.model) &&
    Number.isFinite(reportedCost) &&
    reportedCost > 0
  ) return reportedCost;
  const pricing = getRowPricing(row);
  // OmO, like Codex, reports reasoning as a subset of `output` (its own
  // usage.cost bills no separate reasoning component), so charging it again
  // here would double-bill every reasoning token. Cline is the same: its
  // `outputTokens` is the AI SDK total (text + reasoning), so
  // reasoning_output_tokens is a subset marker, never a second line item.
  const reasoningIncludedInOutput =
    row.source === "codex" ||
    row.source === "trae-cn" ||
    row.source === "acode" ||
    row.source === "astudio" ||
    // Verified raw agent-JSONL usage where reasoning is a subset of the raw
    // output field (2026-12-17 autoclaw: 127/127 messages; cola: 3/3).
    // junie has no verified raw sample on this machine, so it is intentionally
    // not exempted here.
    row.source === "autoclaw" ||
    row.source === "cola" ||
    row.source === "every-code" ||
    row.source === "omo" ||
    row.source === "cline" ||
    row.source === "muse";
  const reasoningCost = reasoningIncludedInOutput
    ? 0
    : (row.reasoning_output_tokens || 0) * (pricing.output || 0);
  const baseCost = (
    ((row.input_tokens || 0) * (pricing.input || 0) +
      (row.output_tokens || 0) * (pricing.output || 0) +
      (row.cached_input_tokens || 0) * (pricing.cache_read || 0) +
      (row.cache_creation_input_tokens || 0) * (pricing.cache_write || 0) +
      reasoningCost) /
    1_000_000
  );

  const model = String(row?.model || "").toLowerCase();
  const usesOpenAILongContextTier =
    model === "gpt-5.6" || model.includes("gpt-5.6-sol") || model.includes("gpt-6-astra") ||
    model.includes("gpt-6-sol") || model.includes("gpt-6.1-sol") ||
    model.includes("gpt-6.2-astra") || model.includes("gpt-6.2-sol") ||
    model.includes("gpt-6.3-astra") || model.includes("gpt-6-3-astra");
  // GPT-5.5 / 5.4 stay out of the long-tier list even though their Standard
  // table has a >272K row: the Fast table prints "-" for those long columns, so
  // a Fast request carries no long rate, and the cloud endpoints implement no
  // long tier at all. Adding them locally would charge the long x fast
  // intersection twice and diverge from the account totals. Revisit only
  // together with a cloud-side long tier.
  // Only Codex collection writes priority_*/ultrafast_* subset columns
  // (Cursor/Trae/Claude do not), so the premium applies only to a Codex row —
  // mirroring the cloud endpoints' `src === "codex"` guard. The multiplier
  // itself still comes from the model's price card; other tiers/models keep
  // Standard, and a non-Codex row carrying stale subset columns is never
  // upcharged.
  const isCodexSource = String(row?.source || "").toLowerCase() === "codex";
  // Only models whose curated entry carries an explicit Fast/priority rate get
  // the tier premium. The other OpenAI tiers have no published priority price,
  // and inventing one is worse than reporting Standard.
  const priorityMultiplier = isCodexSource ? Number(pricing.priority_multiplier) : NaN;
  const hasPriorityRates = Number.isFinite(priorityMultiplier) && priorityMultiplier > 1;
  const ultrafastMultiplierEarly = isCodexSource ? Number(pricing.ultrafast_multiplier) : NaN;
  const ultrafastRegularMultiplier = isCodexSource ? Number(pricing.ultrafast_regular_multiplier) : NaN;
  const ultrafastPromotionEndsAt = Date.parse(pricing.ultrafast_promotion_ends_at || "");
  // A dated promotion can lower the Ultrafast multiplier temporarily (GPT-6.2
  // is 3x through 2027-03-01, then 6x). Pick the rate in force at request time,
  // not at report time, so re-pricing an old row does not silently double it.
  const ultrafastMultiplier = (
    Number.isFinite(ultrafastPromotionEndsAt) &&
    Number.isFinite(ultrafastRegularMultiplier) && ultrafastRegularMultiplier > 1 &&
    rowTimeMs(row) >= ultrafastPromotionEndsAt
  ) ? ultrafastRegularMultiplier : ultrafastMultiplierEarly;
  const hasUltrafastRatesEarly = Number.isFinite(ultrafastMultiplier) && ultrafastMultiplier > 1;
  if (!usesOpenAILongContextTier && !hasPriorityRates && !hasUltrafastRatesEarly) return baseCost;

  const bounded = (value, total) => Math.min(
    Math.max(0, Number(value) || 0),
    Math.max(0, Number(total) || 0),
  );
  // Both premium families below read "observed subset" columns: how much of the
  // row's own token columns came from requests with a given property. They are
  // annotations, never addends — total_tokens stays the sum of the base columns
  // whether or not they are present, and a legacy row that omits them prices
  // exactly as it did before.
  //
  // The parser records only usage from requests whose cache-inclusive input
  // exceeded 272K. OpenAI prices the whole such request at 2x input and 1.5x
  // output, so add the premium over the standard-rate base exactly once.
  const longInput = bounded(row.long_context_input_tokens, row.input_tokens);
  const longCached = bounded(row.long_context_cached_input_tokens, row.cached_input_tokens);
  const longCacheWrite = bounded(
    row.long_context_cache_creation_input_tokens,
    row.cache_creation_input_tokens,
  );
  const longOutput = bounded(row.long_context_output_tokens, row.output_tokens);
  const longReasoning = reasoningIncludedInOutput
    ? 0
    : bounded(row.long_context_reasoning_output_tokens, row.reasoning_output_tokens);
  const longContextPremium = usesOpenAILongContextTier ? (
    longInput * (pricing.input || 0) +
    longCached * (pricing.cache_read || 0) +
    longCacheWrite * (pricing.cache_write || 0) +
    0.5 * longOutput * (pricing.output || 0) +
    0.5 * longReasoning * (pricing.output || 0)
  ) / 1_000_000 : 0;

  const hasUltrafastRates = hasUltrafastRatesEarly;
  if (!hasPriorityRates && !hasUltrafastRates) return baseCost + longContextPremium;

  // Shared helper: premium for one observed speed-tier subset. Fast and Ultrafast
  // are mutually exclusive per request; both can appear in one aggregated row.
  function tierPremium(multiplier, prefix) {
    if (!(Number.isFinite(multiplier) && multiplier > 1)) return 0;
    const tierInput = bounded(row[`${prefix}input_tokens`], row.input_tokens);
    const tierCached = bounded(row[`${prefix}cached_input_tokens`], row.cached_input_tokens);
    const tierCacheWrite = bounded(
      row[`${prefix}cache_creation_input_tokens`],
      row.cache_creation_input_tokens,
    );
    const tierOutput = bounded(row[`${prefix}output_tokens`], row.output_tokens);
    const tierReasoning = reasoningIncludedInOutput
      ? 0
      : bounded(row[`${prefix}reasoning_output_tokens`], row.reasoning_output_tokens);
    const tierBase = (
      tierInput * (pricing.input || 0) +
      tierCached * (pricing.cache_read || 0) +
      tierCacheWrite * (pricing.cache_write || 0) +
      tierOutput * (pricing.output || 0) +
      tierReasoning * (pricing.output || 0)
    ) / 1_000_000;
    const tierLong = usesOpenAILongContextTier ? (
      bounded(row[`${prefix}long_context_input_tokens`], Math.min(tierInput, longInput)) *
        (pricing.input || 0) +
      bounded(row[`${prefix}long_context_cached_input_tokens`], Math.min(tierCached, longCached)) *
        (pricing.cache_read || 0) +
      bounded(
        row[`${prefix}long_context_cache_creation_input_tokens`],
        Math.min(tierCacheWrite, longCacheWrite),
      ) * (pricing.cache_write || 0) +
      0.5 * bounded(row[`${prefix}long_context_output_tokens`], Math.min(tierOutput, longOutput)) *
        (pricing.output || 0) +
      0.5 * bounded(
        row[`${prefix}long_context_reasoning_output_tokens`],
        Math.min(tierReasoning, longReasoning),
      ) * (pricing.output || 0)
    ) / 1_000_000 : 0;
    return (multiplier - 1) * (tierBase + tierLong);
  }

  // Astra Fast is a flat multiple of whichever context tier the request was on
  // (short 10/1/12.5/50 -> 20/2/25/100; long 20/2/25/75 -> 40/4/50/150), so the
  // tier multiplier and the long-context premium are orthogonal: a request that
  // is both bills at the LONG rate times the multiplier, not standard times the
  // multiplier. That needs the intersection, which is why the parser records
  // priority_long_context_* alongside priority_*; without it (queue rows, which
  // carry no context-length subset at all) the overlap is 0 and the premium
  // falls back to the short-context multiple, matching the row's own base.
  // Ultrafast mirrors the same shape with ultrafast_* / ultrafast_multiplier (6x).
  const priorityPremium = tierPremium(priorityMultiplier, "priority_");
  const ultrafastPremium = tierPremium(ultrafastMultiplier, "ultrafast_");
  return baseCost + longContextPremium + priorityPremium + ultrafastPremium;
}

// #975 (upstream PR 975 absorption): split one row's cost across its observed
// speed tiers. Codex Fast/Ultrafast ride their own multiplier over the
// standard rates; computeRowCost is the single source of truth for that math.
// Price each observed subset as a complete row, including its standard-rate
// base and observed long-context intersection, rather than reporting only the
// premium and incorrectly assigning its base cost to Standard.
// Returns null for rows without any observed subset; a zero split (e.g. an
// authoritative-cost source) is returned as-is and the UI hides it.
const SPEED_TIER_PREFIXES = ["priority_", "ultrafast_"];
const SPEED_TIER_BASE_COLUMNS = [
  "input_tokens",
  "cached_input_tokens",
  "cache_creation_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
];

function rowHasSpeedTierSubsets(row) {
  return SPEED_TIER_PREFIXES.some((prefix) =>
    SPEED_TIER_BASE_COLUMNS.some((column) => Number(row?.[`${prefix}${column}`]) > 0),
  );
}

function speedTierRow(row, prefix) {
  const out = { ...row };
  const bounded = (value, total) => Math.min(Math.max(0, Number(value) || 0), Math.max(0, Number(total) || 0));
  for (const column of SPEED_TIER_BASE_COLUMNS) {
    out[column] = bounded(row[`${prefix}${column}`], row[column]);
    out[`long_context_${column}`] = bounded(row[`${prefix}long_context_${column}`], Math.min(out[column], Number(row[`long_context_${column}`]) || 0));
    for (const candidate of SPEED_TIER_PREFIXES) {
      out[`${candidate}${column}`] = candidate === prefix ? out[column] : 0;
      out[`${candidate}long_context_${column}`] = candidate === prefix ? out[`long_context_${column}`] : 0;
    }
  }
  return out;
}

function computeRowSpeedTierSplit(row) {
  if (!rowHasSpeedTierSubsets(row)) return null;
  // A provider-reported total has no observed per-tier bill to allocate.
  const reportedCost = Number(row?.total_cost_usd);
  if (hasAuthoritativeRowCost(row?.source, row?.model) && Number.isFinite(reportedCost) && reportedCost > 0)
    return { priority_cost_usd: 0, ultrafast_cost_usd: 0 };
  const priority = computeRowCost(speedTierRow(row, "priority_"));
  const ultrafast = computeRowCost(speedTierRow(row, "ultrafast_"));
  return { priority_cost_usd: priority, ultrafast_cost_usd: ultrafast };
}

// Backwards-compatible MODEL_PRICING export. Test at
// test/model-breakdown.test.js:236 reads `localApi.MODEL_PRICING["kiro-agent"]`
// and expects { input, output, cache_read, cache_write } shape. We expose the
// CURATED.exact map (which contains the kiro entries by design); LiteLLM
// entries are NOT included here because they're keyed dynamically and the old
// table was authoritative for what is now CURATED.
const MODEL_PRICING = curatedOverrides.exact;

module.exports = {
  DEEPSEEK_TIME_PRICED_MODELS,
  QODER_INTL_CREDIT_REFERENCE_MODEL,
  QODER_INTL_CREDIT_LABEL_MARKER,
  ensurePricingLoaded,
  getPricingRevision,
  getModelPricing,
  getModelPricingInfo,
  getRowPricing,
  datedRowDay,
  computeRowCost,
  computeRowSpeedTierSplit,
  hasAuthoritativeRowCost,
  resetPricingForTests,
  MODEL_PRICING,
  ZERO_PRICING,
  OPENAI_LONG_CONTEXT_INPUT_THRESHOLD,
  // Internal hooks for tests.
  __getStateForTests: () => state,
};
