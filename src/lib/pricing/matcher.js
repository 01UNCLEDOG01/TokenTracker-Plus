// Pure pricing-lookup logic. No I/O, no async. Tested in isolation.
//
// Resolve order:
//   0. CURATED source exact match (source-specific pricing)
//   1. CURATED exact match (self-defined aliases like kiro-*, hy3-*)
//   2. LiteLLM exact match (mainstream claude/gpt-5/gemini)
//   3. CURATED alias (e.g. "auto" -> "composer-1")
//   4. CURATED fuzzy substring (e.g. "kiro-future-xyz" matches via "kiro")
//   5. LiteLLM suffix-strip (gpt-5-codex-high-fast -> gpt-5-codex)
//   5b. LiteLLM provider-prefix strip (mimo-v2.5-pro -> openrouter/xiaomi/mimo-v2.5-pro)
//   6. LiteLLM reverse substring (longest-key first)
//   7. null  (caller decides what to do — typically zero-pricing + negative cache)

const GPT63_SUFFIX_RE = /^astra(?:-(?:xhigh|high|medium|low|max|priority))?(?:-fast)?$/;

const SUFFIX_STRIP_PATTERNS = [
  /-xhigh-fast$/,
  /-high-fast$/,
  /-medium-fast$/,
  /-low-fast$/,
  /-xhigh$/,
  /-high$/,
  /-medium$/,
  /-low$/,
  /-fast$/,
];

function stripReasoningSuffix(model) {
  for (const re of SUFFIX_STRIP_PATTERNS) {
    if (re.test(model)) return model.replace(re, "");
  }
  return model;
}

function normalizeAntigravityModel(model) {
  if (!model || typeof model !== "string") return model;
  let lower = model
    .trim()
    .replace(/\([^)]*\)/g, " ")
    .replace(/\b(thinking|minimal|xhigh|high|medium|low|fast)\b/gi, " ")
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  lower = stripReasoningSuffix(lower);

  // Antigravity tags the same Gemini SKU with router tier labels; upstream
  // prices the plain id. Drop only those two, so -lite/-image/-live/-cyber
  // stay distinct SKUs.
  lower = lower.replace(/^(gemini-3\.\d+-flash)-(?:n|tiered)$/, "$1");

  if (lower.startsWith("gemini-claude-") || lower.startsWith("gemini-gpt-")) {
    lower = lower.substring(7);
  }

  if (/^claude-(sonnet|opus|haiku|fable|mythos)-4\.\d+/.test(lower)) {
    return lower.replace(/^claude-(sonnet|opus|haiku)-4\.(\d+)/, "claude-$1-4-$2");
  }
  // NOTE: keep the -free suffix on the same card. Fork rule (AGENTS.md): the
  // upstream "-free => zero price" semantics is permanently rejected, so a free
  // route is still valued at the published list rate. Excluding it here made
  // those rows unpriced ($0), which is the rejected behaviour by another name.
  if (lower.startsWith("gpt-oss-120b")) return "antigravity-gpt-oss-120b";
  if (lower === "orchestrator" || lower === "antigravity-orchestrator" || (lower.includes("orchestrator") && lower.includes("argon"))) return "antigravity-orchestrator";

  return lower;
}

// Zed stores model names inconsistently across versions and providers: a mix
// of canonical ids (`gpt-5.5`, `claude-opus-4.8`) and human display names
// (`Claude Sonnet 4`, `GPT-5 (Preview)`, `Gemini 3 Pro (Preview)`). Map both to
// the pricing engine's keys for cost lookup ONLY — the raw name is still what
// gets stored/displayed. Unlike normalizeAntigravityModel we must NOT strip the
// word "fast" (it is part of `grok-code-fast-1`) and we keep dotted GPT minors
// (`gpt-5.2`) while hyphenating Claude minors (`claude-opus-4.8` ->
// `claude-opus-4-8`) to match each family's LiteLLM/curated key style.
function normalizeZedModel(model) {
  if (!model || typeof model !== "string") return model;
  let m = model
    .trim()
    .replace(/\([^)]*\)/g, " ") // drop "(Preview)" and similar qualifiers
    .toLowerCase()
    .replace(/[^a-z0-9./]+/g, "-") // spaces/underscores -> hyphen; keep . and /
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  if (/^claude-(sonnet|opus|haiku)-\d+\.\d+/.test(m)) {
    m = m.replace(/^(claude-(?:sonnet|opus|haiku|fable|mythos)-\d+)\.(\d+)/, "$1-$2");
  }
  return m;
}

// Claude desktop/CLI sometimes reports display-style names such as
// `claude-opus-4.8` or `Claude Opus 4.8`, while curated keys use Anthropic's
// historical dash style (`claude-opus-4-8`). Relay/gateway backends (OpenRouter
// and API proxies) add a provider path prefix and may invert tier/version order
// — e.g. `anthropic/claude-4.6-opus-20260205` — which previously rendered $0
// because the prefix slash got flattened to a dash and the order never matched.
function normalizeClaudeModel(model) {
  if (!model || typeof model !== "string") return model;
  // Drop the provider path prefix relays prepend ("anthropic/...",
  // "openrouter/anthropic/...") so only the bare Claude id reaches the cleanup
  // and lookups below. Without this the "/" is flattened to "-" by the regex
  // step, breaking both the exact and provider-prefix-strip matches.
  const base = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;
  let m = base
    .trim()
    .replace(/\([^)]*\)/g, " ")
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");

  if (/^claude-(sonnet|opus|haiku|fable|mythos)-\d+\.\d+/.test(m)) {
    return m.replace(/^(claude-(?:sonnet|opus|haiku|fable|mythos)-\d+)\.(\d+)/, "$1-$2");
  }
  if (/^(sonnet|opus|haiku|fable|mythos)-\d+[.-]\d+/.test(m)) {
    return m
      .replace(/^(sonnet|opus|haiku|fable|mythos)-/, "claude-$1-")
      .replace(/^(claude-(?:sonnet|opus|haiku|fable|mythos)-\d+)\.(\d+)/, "$1-$2");
  }
  // Some relays invert tier/version order (`claude-4.6-opus` instead of the
  // canonical `claude-opus-4-6`). Restore it ONLY for major>=4 — Claude 3.x is
  // genuinely version-first (`claude-3-5-sonnet`, `claude-3-opus`) and must stay
  // untouched.
  if (/^claude-(?:[4-9]|\d{2,})[.-]\d+-(?:sonnet|opus|haiku)/.test(m)) {
    return m.replace(/^claude-(\d+)[.-](\d+)-(sonnet|opus|haiku)/, "claude-$3-$1-$2");
  }

  return m;
}

// Cursor decorates model ids with reasoning effort and sometimes places the
// Claude version before the tier. Normalize those lookup-only aliases while
// preserving Cursor Grok Fast SKUs (4.5/4.6/4.7 Fast rates are not the base
// rates). Gemini 4 Argon effort suffixes (-high/-medium/-low/-minimal) are
// stripped with the shared decorations set below.
function normalizeCursorModel(model) {
  if (!model || typeof model !== "string") return model;
  let m = model
    .trim()
    .replace(/\([^)]*\)/g, " ")
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  const parts = m.split("-");
  const isFast = parts.includes("fast");

  if (/^(?:cursor-)?grok-4[.-]7(?:-|$)/.test(m)) {
    return isFast ? "cursor-grok-4.7-fast" : "cursor-grok-4.7";
  }
  if (/^(?:cursor-)?grok-4[.-]6(?:-|$)/.test(m)) {
    return isFast ? "cursor-grok-4.6-fast" : "cursor-grok-4.6";
  }
  if (/^(?:cursor-)?grok-4[.-]5(?:-|$)/.test(m)) {
    return isFast ? "cursor-grok-4.5-fast" : "cursor-grok-4.5";
  }

  // `fast` can be a separately priced SKU (for example composer-2-fast and
  // claude-opus-5-fast). Preserve it for the exact lookups below; when it is
  // merely a decoration, lookupPricing's later suffix-strip still falls back
  // to the base LiteLLM model. Gemini Argon uses "minimal" as an effort level.
  const decorations = new Set(["thinking", "xhigh", "high", "medium", "low", "minimal"]);
  m = parts.filter((part) => !decorations.has(part)).join("-");
  if (m.startsWith("claude-")) return normalizeClaudeModel(m);
  return m;
}

// WorkBuddy's auto-router records the model as the literal "auto" and never
// exposes the underlying model it picked. That collides with Cursor's curated
// alias ("auto" -> "composer-1"), which would misprice WorkBuddy usage as
// Cursor's Composer. Map it instead to hy3-preview-agent — WorkBuddy's default
// Tencent Hunyuan model — mirroring how Cursor's "auto" maps to its own default
// (composer-1). The auto-router can pick pricier models, so this can slightly
// under-count, but it tracks the token cost of WorkBuddy's representative model
// rather than an unrelated vendor's. (The raw "auto" string is still
// stored/displayed; only the pricing lookup is remapped.)
function normalizeWorkbuddyModel(model) {
  if (typeof model === "string" && model.trim().toLowerCase() === "auto") {
    return "hy3-preview-agent";
  }
  return model;
}

function normalizeIFlytekMaasModel(model) {
  if (!model || typeof model !== "string") return model;
  const trimmed = model.trim();
  const lower = trimmed.toLowerCase();
  // The default Agent slug maps to the Spark X2 service in the supplied price list.
  if (lower === "xsparkx2agent") return "xsparkx2";
  return trimmed;
}

// Trae CN reports some model ids with underscore-separated segments
// (`deepseek_v4_pro`), while every pricing key in the same family is
// dash-spelled (`deepseek-v4-pro`). Normalizing the separator is lookup-only
// (the raw name is still stored/displayed) and is what lets the DeepSeek
// time-of-use discount — a substring check against the dash spelling — apply
// to these rows too.
function normalizeTraeCnModel(model) {
  if (typeof model !== "string") return model;
  return model.replace(/_/g, "-");
}

// Unsloth Studio can mix local engines and paid API providers in one database.
// The parser qualifies metered models with their provider and marks local,
// subscription-backed, or ambiguous custom routes as unpriced. Returning a
// sentinel here prevents the generic reverse-substring matcher from mistaking
// a locally hosted model name for the similarly named cloud SKU.
function normalizeUnslothModel(model) {
  if (typeof model !== "string") return model;
  const lower = model.trim().toLowerCase();
  if (lower.startsWith("local/") || lower.startsWith("unpriced/")) {
    return "__tokentracker_unpriced_unsloth_model__";
  }
  return model;
}

// Qoder CN's model rows arrive from two places: raw local transcripts, and the
// credits-derived estimate rows synthesised by qoder-cn-estimate.js. The
// estimate rows decorate the id with a "（估算）" (estimated) suffix, and Qoder's
// auto-router is recorded as the literal "Auto" — neither is a real SKU. Strip
// the decoration, then map the router onto Qoder CN's representative model
// (Qwen3.8-Flash), the same way WorkBuddy's "auto" maps to its default. Without
// the router remap, "Auto（估算）" would fall through to the Cursor alias
// ("auto" -> composer-1) and bill Qoder usage at an unrelated vendor's rate.
const QODER_CN_ESTIMATE_SUFFIX = "（估算）";
function normalizeQoderCnModel(model) {
  if (typeof model !== "string") return model;
  const bare = model.endsWith(QODER_CN_ESTIMATE_SUFFIX)
    ? model.slice(0, -QODER_CN_ESTIMATE_SUFFIX.length)
    : model;
  if (bare.trim().toLowerCase() === "auto") return "qwen3.8-flash";
  // Qoder's API reports mixed-case ids ("Qwen3.8-Max") while every curated /
  // LiteLLM key is lowercase; fold the case here so the pricing lookup lands.
  return bare.trim().toLowerCase();
}

// Per-source model-name normalizers, applied at pricing-lookup time only (the
// raw model name is preserved for storage/display). Add a source here when its
// model strings don't match the LiteLLM/curated keys verbatim.
const SOURCE_MODEL_NORMALIZERS = {
  acode: normalizeIFlytekMaasModel,
  antigravity: normalizeAntigravityModel,
  claude: normalizeClaudeModel,
  cursor: normalizeCursorModel,
  "pi-anthropic": normalizeClaudeModel,
  "prime-agent-anthropic": normalizeClaudeModel,
  "qoder-cn": normalizeQoderCnModel,
  "trae-cn": normalizeTraeCnModel,
  zed: normalizeZedModel,
  unsloth: normalizeUnslothModel,
  workbuddy: normalizeWorkbuddyModel,
};

// Pre-compile curated fuzzy needles and version-bounded RegExps once per array
// instead of allocating new RegExp instances on every lookup miss. Guard against
// same-length in-place mutation by comparing item match/ref pairs.
const compiledFuzzyCache = new WeakMap();
function getCompiledFuzzyEntries(fuzzyList) {
  let cached = compiledFuzzyCache.get(fuzzyList);
  if (cached && cached.sourceLength === fuzzyList.length) {
    let unchanged = true;
    for (let i = 0; i < fuzzyList.length; i += 1) {
      const item = fuzzyList[i];
      const snap = cached.snapshot[i];
      if (!item || item.match !== snap.match || item.ref !== snap.ref) {
        unchanged = false;
        break;
      }
    }
    if (unchanged) return cached.entries;
  }
  const entries = [];
  const snapshot = new Array(fuzzyList.length);
  for (let i = 0; i < fuzzyList.length; i += 1) {
    const item = fuzzyList[i];
    snapshot[i] = { match: item?.match, ref: item?.ref };
    if (!item || !item.match || !item.ref) continue;
    const needle = item.match.toLowerCase();
    let bounded = null;
    if (/^(?:fable|mythos)-5[.-]2(?:-fast)?$/.test(needle) || /^mythos-5[.-]1$/.test(needle)) {
      bounded = new RegExp(`${needle.replace(".", "\\.")}(?:$|[^0-9.])`);
    } else if (/^mythos-5$/.test(needle)) {
      bounded = new RegExp("mythos-5(?:$|[^0-9.-])");
    }
    const allowsHealthcare = /healthcare/.test(needle);
    entries.push({ ref: item.ref, needle, bounded, allowsHealthcare });
  }
  compiledFuzzyCache.set(fuzzyList, { sourceLength: fuzzyList.length, snapshot, entries });
  return entries;
}

// Memoise a derived lookup index per LiteLLM catalog object:
// - bareSuffixMap: O(1) provider-prefix strip candidates at EVERY "/" boundary
//   (e.g. both "/model" and "/vendor/model" for "openrouter/vendor/model"),
//   pre-sorted lexicographically to preserve deterministic smallest-key tie-break
// - sortedEntries: longest-key-first entries with precomputed lowercase and
//   healthcare flags for reverse-substring matching.
const litellmIndexCache = new WeakMap();
function getLitellmIndex(litellm) {
  let cached = litellmIndexCache.get(litellm);
  if (cached) return cached;
  const keys = Object.keys(litellm);
  const bareSuffixMap = new Map();
  for (const key of keys) {
    const keyLower = key.toLowerCase();
    for (let slash = keyLower.indexOf("/"); slash > 0; slash = keyLower.indexOf("/", slash + 1)) {
      const suffix = keyLower.slice(slash);
      let list = bareSuffixMap.get(suffix);
      if (!list) {
        list = [];
        bareSuffixMap.set(suffix, list);
      }
      list.push(key);
    }
  }
  for (const list of bareSuffixMap.values()) {
    if (list.length > 1) list.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }
  const sortedEntries = keys
    .slice()
    .sort((a, b) => b.length - a.length)
    .map((key) => {
      const keyLower = key.toLowerCase();
      return {
        key,
        keyLower,
        hasHealthcare: /healthcare/.test(keyLower),
      };
    });
  cached = { bareSuffixMap, sortedEntries };
  litellmIndexCache.set(litellm, cached);
  return cached;
}

function buildDotRestoredModel(model) {
  if (typeof model !== "string") return "";
  const lower = model.toLowerCase();
  const restored = lower.replace(/(\d+)-(\d+)/g, "$1.$2");
  return restored === lower ? "" : restored;
}

function lookupExactCaseInsensitive(table, model) {
  if (!table || !model) return null;
  if (table[model]) return table[model];
  const lower = model.toLowerCase();
  for (const key of Object.keys(table)) {
    if (key.toLowerCase() === lower) return table[key];
  }
  return null;
}

function lookupContainedExactCaseInsensitive(table, model) {
  if (!table || !model) return null;
  const lower = model.toLowerCase();
  const keys = Object.keys(table).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    const start = lower.indexOf(key.toLowerCase());
    if (start < 0) continue;
    // A model generation must not match a later numeric version (Opus 5.5
    // is a separate SKU from Opus 5). Dated and provider suffixes still work.
    const suffix = lower.slice(start + key.length);
    if (/^[.\d]/.test(suffix)) continue;
    if (/(?:^|-)healthcare(?:-|$)/.test(suffix)) continue;
    return table[key];
  }
  return null;
}

function hasRejectedRawGpt63Suffix(rawLower, sourceKey) {
  if (sourceKey !== "cursor" && sourceKey !== "antigravity") return false;
  const trimmed = rawLower.trim().replace(/[^a-z0-9.\/]+/g, "-").replace(/^openai[\/-]/, "");
  const match = trimmed.match(/(?:^|\/)gpt-6(?:\.3|-3)-(.+)$/);
  if (!match) return false;
  return !GPT63_SUFFIX_RE.test(match[1]);
}

function lookupPricing(model, { curated, litellm, source } = {}) {
  if (!model || typeof model !== "string") {
    return { hit: false, source: "empty", value: null };
  }
  const rawLower = model.toLowerCase();
  const sourceKey = typeof source === "string" ? source.trim().toLowerCase() : "";
  // Source-specific normalizers may remove decorations for other model
  // families. Validate raw GPT-6.3 ids first so stripping `minimal`,
  // `thinking`, or reordered Fast/effort fragments cannot make an unknown
  // variant inherit Astra's rate. This gate is deliberately GPT-6.3-only.
  if (hasRejectedRawGpt63Suffix(rawLower, sourceKey)) {
    return { hit: false, source: "miss", value: null };
  }
  const normalize = typeof source === "string" ? SOURCE_MODEL_NORMALIZERS[sourceKey] : null;
  const lookupModel = normalize ? normalize(model) : model;
  const lower = lookupModel.toLowerCase();
  const dotForm = buildDotRestoredModel(lookupModel);

  // 0. CURATED source exact. Source-specific prices apply only to their source,
  // preventing collisions with public prices for same-named models from other CLIs.
  if (sourceKey === "workbuddy-ai" && lower.trim() === "auto") {
    return { hit: false, source: "miss", value: null };
  }
  if (sourceKey === "cline" && lower.endsWith(":free")) {
    return {
      hit: true,
      source: "curated:cline-free-suffix",
      value: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
    };
  }
  // AStudio does not disclose its routed model. Stop before generic aliases
  // and fuzzy matching can turn an unresolved router into a priced model.
  if (sourceKey === "acode" && (lower === "auto" || lower.endsWith("-auto"))) {
    return { hit: false, source: "miss", value: null };
  }
  // Product ruling W04-A: unresolved "auto" router MUST NOT borrow another
  // vendor's price across sources. Cursor keeps its own composer-1 alias;
  // workbuddy / qoder-cn already remap above via SOURCE_MODEL_NORMALIZERS.
  // Every other source (including trae / trae-cn / unknown) stays unpriced
  // and stops before LiteLLM `openrouter/openrouter/auto` (which is $0 "free").
  if (lower.trim() === "auto") {
    if (sourceKey === "cursor" && curated.exact && curated.exact["composer-1"]) {
      return { hit: true, source: "curated:source-alias", value: curated.exact["composer-1"] };
    }
    return { hit: false, source: "miss", value: null };
  }
  const sourceExact = curated.source_exact?.[sourceKey];
  if (sourceExact) {
    const sourceValue = lookupExactCaseInsensitive(sourceExact, lookupModel);
    if (sourceValue) {
      return { hit: true, source: "curated:source-exact", value: sourceValue };
    }
  }

  // 1. CURATED exact
  // Qwen Flash's provider-qualified and dated IDs share the reference SKU.
  // Keep the boundary strict: Flash-Next and Max have independent prices.
  if (/(?:^|\/)qwen3[.-]8-flash(?:-\d{4}-\d{2}-\d{2})?$/.test(lower.trim()) && curated.exact?.["qwen3.8-flash"]) {
    return { hit: true, source: "curated:exact", value: curated.exact["qwen3.8-flash"] };
  }
  // Same boundary for Max: its own SKU and its own entry, matched off the
  // lowercased id so mixed-case reporters ("Qwen3.8-Max" from Qoder's API) land.
  if (/(?:^|\/)qwen3[.-]8-max(?:-\d{4}-\d{2}-\d{2})?$/.test(lower.trim()) && curated.exact?.["qwen3.8-max"]) {
    return { hit: true, source: "curated:exact", value: curated.exact["qwen3.8-max"] };
  }
  if (curated.exact && curated.exact[lookupModel]) {
    return { hit: true, source: "curated:exact", value: curated.exact[lookupModel] };
  }
  const curatedDotExact = lookupExactCaseInsensitive(curated.exact, dotForm);
  if (curatedDotExact) {
    return { hit: true, source: "curated:exact-dot", value: curatedDotExact };
  }
  // Mixed-case reporters ("Qwen3.7-Plus" from Trae CN) miss the lowercase
  // curated keys verbatim, and buildDotRestoredModel returns "" when there is
  // no digit-dash-digit run to restore, which skipped the case-insensitive
  // pass above entirely. Try the raw name case-insensitively too — mirrors
  // the edge's `MODEL_PRICING[model] || MODEL_PRICING[model.toLowerCase()]`.
  const curatedCiExact = lookupExactCaseInsensitive(curated.exact, lookupModel);
  if (curatedCiExact) {
    return { hit: true, source: "curated:exact-ci", value: curatedCiExact };
  }

  // 2. LiteLLM exact
  if (litellm && litellm[lookupModel]) {
    return { hit: true, source: "litellm:exact", value: litellm[lookupModel] };
  }
  const litellmDotExact = lookupExactCaseInsensitive(litellm, dotForm);
  if (litellmDotExact) {
    return { hit: true, source: "litellm:exact-dot", value: litellmDotExact };
  }

  // GPT-6.3 Astra: exact family, provider prefix, reasoning effort, and Fast
  // decorations share the official base rate. Unknown variants stay unpriced.
  const gpt63Candidates = [lower.trim(), dotForm.trim()]
    .map((value) => value.replace(/^openai[\/-]/, ""))
    .map((value) => value.match(/(?:^|\/)gpt-6\.3-(.+)$/)?.[1] || null)
    .filter(Boolean);
  if (gpt63Candidates.length) {
    for (const suffix of gpt63Candidates) {
      const value = curated.exact?.["gpt-6.3-astra"];
      if (value && GPT63_SUFFIX_RE.test(suffix)) {
        return { hit: true, source: "curated:gpt-6.3", value };
      }
    }
    return { hit: false, source: "miss", value: null };
  }

  // Unknown GPT-6.2 variants stay unpriced (upstream #1139). Only Astra, Sol,
  // Astra Law and the two Healthcare configurations have confirmed rates.
  // Healthcare accepts reasoning/Fast decorations but publishes no Ultrafast
  // tier; Law remains exact-only. Check the dot-restored form too.
  const gpt62Candidates = [lower.trim(), dotForm.trim()]
    .map((value) => value.match(/(?:^|\/)gpt-6\.2-(.+)$/)?.[1] || null)
    .filter(Boolean);
  if (gpt62Candidates.length) {
    for (const suffix of gpt62Candidates) {
      let key = null;
      if (suffix === "astra-law") key = "gpt-6.2-astra-law";
      else if (/^(?:astra|sol)-healthcare(?:-(?:xhigh|high|medium|low|minimal|priority))?(?:-fast)?$/.test(suffix)) {
        key = suffix.startsWith("astra-") ? "gpt-6.2-astra-healthcare" : "gpt-6.2-sol-healthcare";
      } else if (/^(?:astra|sol)(?:-(?:xhigh|high|medium|low|minimal|priority|ultrafast))?(?:-fast)?$/.test(suffix)) {
        key = suffix.startsWith("astra") ? "gpt-6.2-astra" : "gpt-6.2-sol";
      }
      const value = key && curated.exact?.[key];
      if (value) return { hit: true, source: "curated:gpt-6.2", value };
    }
    return { hit: false, source: "miss", value: null };
  }

  // The retired preview alias is valid only as the exact callable id. Provider
  // prefixes and source-normalized separators are aliases; dated snapshots,
  // local/custom namespaces, Cline gateways and Batch/Flex delivery ids are not.
  const unpricedByNormalizer =
    lookupModel === "__tokentracker_unpriced_unsloth_model__" ||
    (sourceKey === "unsloth" && (rawLower.startsWith("local/") || rawLower.startsWith("unpriced/")));
  const clineGateway =
    sourceKey === "cline" &&
    (/(?:^|\/)cline-(?:free|pass)\//.test(rawLower) ||
      /(?:^|[^a-z0-9])cline-(?:free|pass)[-/]/.test(lower) ||
      /(?:^|[^a-z0-9])cline-(?:free|pass)[-/]/.test(rawLower));
  const deliverySku =
    /(?:^|[-/:_])(?:batch|flex)(?:$|[-/:_])/.test(lower) ||
    /(?:^|[-/:_])(?:batch|flex)(?:$|[-/:_])/.test(rawLower);
  const previewCandidate =
    /(?:^|[\/._-])qwen4-max-preview$/.test(lower.trim()) ||
    /(?:^|[\/._-])qwen4-max-preview$/.test(rawLower.trim());
  if (previewCandidate) {
    if (unpricedByNormalizer || clineGateway || deliverySku) {
      return { hit: false, source: "miss", value: null };
    }
    if (curated.exact?.["qwen4-max-preview"]) {
      return { hit: true, source: "curated:exact", value: curated.exact["qwen4-max-preview"] };
    }
  }
  if (
    /(?:^|[\/._-])qwen4-max-preview-/.test(lower) ||
    /(?:^|[\/._-])qwen4-max-preview-/.test(rawLower)
  ) {
    return { hit: false, source: "unverified-preview-snapshot", value: null };
  }

  // qwen4-max is exact-SKU only (upstream TT #1145): the bare id and dated
  // snapshots share the Singapore international card; unknown suffixes do not.
  const qwen4MaxCandidates = [lower.trim(), dotForm.trim()]
    .filter((value) => /(?:^|\/)qwen4-max/.test(value));
  if (qwen4MaxCandidates.length) {
    const served = qwen4MaxCandidates.some((value) => (
      /(?:^|\/)qwen4-max(?:-\d{4}-\d{2}-\d{2})?$/.test(value)
    ));
    if (!served) return { hit: false, source: "miss", value: null };
  }

  // Gemini 4 Neon is strict (upstream TT #1149): the bare id, dotted spellings,
  // effort suffixes and Antigravity serving-arm variants (-control, -tiered)
  // share the card; `-lite` and other unknown suffixes stay unpriced.
  // Argon/carbon/hydrogen keep their #1075 variant inheritance — only the
  // new Neon SKU is guarded. Serving-arm suffixes resolved via fuzzy aliases.
  const neonCandidates = [lower.trim(), dotForm.trim()]
    .filter((value) => /(?:^|\/)gemini-4[.-]neon/.test(value));
  if (neonCandidates.length) {
    const served = neonCandidates.some((value) => (
      /(?:^|\/)gemini-4[.-]neon(?:-(?:control|tiered)(?:-(?:minimal|low|medium|high|xhigh))?|-(?:minimal|low|medium|high|xhigh)(?:-(?:control|tiered))?)?$/.test(value)
    ));
    if (!served) return { hit: false, source: "miss", value: null };
  }

  // Gemini 4 Helium follows the same strict SKU guard as Neon: bare, dotted,
  // unversioned (`gemini-helium`), compact (`gemini4helium`), effort suffixes,
  // and Antigravity serving-arm variants (-control, -tiered) share the card;
  // `-lite` and other unknown suffixes stay unpriced.
  const heliumCandidates = [lower.trim(), dotForm.trim()]
    .filter((value) => /(?:^|\/)(?:gemini-4[.-]helium|gemini-helium|gemini4helium)/.test(value));
  if (heliumCandidates.length) {
    const served = heliumCandidates.some((value) => (
      /(?:^|\/)(?:gemini-4[.-]helium|gemini-helium|gemini4helium)(?:-(?:control|tiered)(?:-(?:minimal|low|medium|high|xhigh))?|-(?:minimal|low|medium|high|xhigh)(?:-(?:control|tiered))?)?$/.test(value)
    ));
    if (!served) return { hit: false, source: "miss", value: null };
  }

  // Claude Mythos/Fable families are exact-SKU only (upstream TT #1145).
  // Without this gate the LiteLLM reverse-substring pass (step 7) prices
  // unknown continuations off whatever mythos/fable key they contain:
  // `claude-mythos-5-20` and `claude-mythos-5-preview` inherit the Mythos 5
  // card, `claude-mythos-5.2.1` / `claude-fable-5.2.1` inherit 5.2. Served =
  // the curated SKUs (5.2/5.2-fast/5.1/5, fable 5/5.2/fast) optionally
  // followed by a decoration whose FIRST character is not a digit or dot —
  // that keeps dated snapshots (`-20261109`), effort/fast suffixes and
  // gateway decorations (`@default`) priced, while version continuations
  // (`5.2.1`, `5-20` → the `2` then `0`) and speculative suffixes stay miss.
  // Bare tier-first forms (`mythos-5-2`) and space display names never match
  // the candidate filter, so their paths are untouched.
  const mythosFableCandidates = [lower.trim(), dotForm.trim()]
    .filter((value) => /(?:^|\/)claude-(?:mythos|fable)-/.test(value));
  if (mythosFableCandidates.length) {
    const served = mythosFableCandidates.some((value) => (
      /(?:^|\/)claude-mythos-5(?:[^0-9.-].*)?$/.test(value) ||
      /(?:^|\/)claude-mythos-5[.-]1(?:[^0-9.].*)?$/.test(value) ||
      /(?:^|\/)claude-mythos-5[.-]2(?:-fast)?(?:[^0-9.].*)?$/.test(value) ||
      /(?:^|\/)claude-fable-5(?:[^0-9.-].*)?$/.test(value) ||
      /(?:^|\/)claude-fable-5[.-]1(?:[^0-9.].*)?$/.test(value) ||
      /(?:^|\/)claude-fable-5[.-]2(?:-fast)?(?:[^0-9.].*)?$/.test(value)
    ));
    if (!served) return { hit: false, source: "miss", value: null };
  }

  // Also block bare `fable-5.1.x` continuations (without `claude-` prefix) so
  // local fuzzy lookup and Edge pricing stay aligned.
  if ([lower.trim(), dotForm.trim()].some((value) => /(?:^|\/)(?:claude-)?fable-5[.-]1[.\d]/.test(value))) {
    return { hit: false, source: "miss", value: null };
  }

  // Cline zero-billing gateway namespaces (`cline-free/*`, `cline-pass/*`) must
  // win before `curated:exact-dot` (mirrors Edge precedence).
  if (clineGateway && curated.exact?.["cline-gateway-models"]) {
    return { hit: true, source: "curated:fuzzy", value: curated.exact["cline-gateway-models"] };
  }

  const curatedDotContainedExact = lookupContainedExactCaseInsensitive(curated.exact, dotForm);
  if (curatedDotContainedExact) {
    return { hit: true, source: "curated:exact-dot", value: curatedDotContainedExact };
  }

  // Floating Fable/Mythos aliases (`claude-(?:fable|mythos)-latest` and every
  // provider's `…/claude-fable-latest`) retarget on each release. Checked
  // 2026-11-10 upstream (#1090): the Anthropic model overview and the Fable 5.2
  // pages do not document the alias, so nothing pins it to 5.2. Mythos joined
  // the same guard on 2026-11-19: its 5.2 prices must not leak into
  // `claude-mythos-latest`, which will point at whatever ships next. Stop here,
  // after exact lookups, so the fuzzy needles cannot price it, but an explicit
  // exact entry added later still wins. Re-check on the next release before
  // pointing it anywhere.
  if (/(?:^|\/)claude-(?:fable|mythos)-latest(?:$|[^a-z0-9])/.test(lower)) {
    return { hit: false, source: "miss", value: null };
  }

  // 3. CURATED alias (literal mapping like "auto" -> "composer-1")
  if (curated.alias && curated.alias[lookupModel] && curated.exact[curated.alias[lookupModel]]) {
    return {
      hit: true,
      source: "curated:alias",
      value: curated.exact[curated.alias[lookupModel]],
    };
  }

  // 4. CURATED fuzzy substring. Also try a dot-restored variant of the input
  // (digits separated by `-` rejoined as `.`) so providers that dash-normalize
  // numeric segments — Droid emits `glm-5-1-0` for upstream `GLM-5.1` — still
  // resolve against dot-keyed curated entries like `glm-5.1`, `glm-4.6`, etc.
  // The regex only fires on digit-dash-digit, so `claude-3-7-sonnet`,
  // `gpt-5-codex`, `gemini-2-5-pro` are unaffected (no digit-pair to rejoin or
  // no matching curated key).
  const lowerHasHealthcare = /(?:^|[-/])healthcare(?:-|$)/.test(lower);
  const dotHasHealthcare = Boolean(dotForm && /(?:^|[-/])healthcare(?:-|$)/.test(dotForm));
  if (Array.isArray(curated.fuzzy)) {
    const compiledFuzzy = getCompiledFuzzyEntries(curated.fuzzy);
    let foldedLower = null;
    for (const { ref, needle, bounded, allowsHealthcare } of compiledFuzzy) {
      if (!curated.exact[ref]) continue;
      if (
        (bounded ? bounded.test(lower) : lower.includes(needle)) &&
        (!lowerHasHealthcare || allowsHealthcare)
      ) {
        return { hit: true, source: "curated:fuzzy", value: curated.exact[ref] };
      }
      if (
        dotForm &&
        (bounded ? bounded.test(dotForm) : dotForm.includes(needle)) &&
        (!dotHasHealthcare || allowsHealthcare)
      ) {
        return { hit: true, source: "curated:fuzzy", value: curated.exact[ref] };
      }
      // Display names ("Claude Fable 5.2", "Fable 5.2 Fast") only reach this
      // scan when no source normalizer ran. Fold spaces for the pinned 5.2
      // needles only — a general fold would price unrelated display names.
      if (bounded) {
        if (foldedLower === null) foldedLower = lower.replace(/[^a-z0-9.]+/g, "-");
        if (bounded.test(foldedLower)) {
          return { hit: true, source: "curated:fuzzy", value: curated.exact[ref] };
        }
      }
    }
  }

  const litellmIndex = litellm ? getLitellmIndex(litellm) : null;

  // 5. LiteLLM suffix-strip
  if (litellm) {
    const stripped = stripReasoningSuffix(lookupModel);
    if (stripped !== lookupModel && litellm[stripped]) {
      return { hit: true, source: "litellm:strip", value: litellm[stripped] };
    }
  }

  // 5b. LiteLLM provider-prefix strip. Queue rows store the bare model name
  // (e.g. "mimo-v2.5-pro"), but LiteLLM keys are provider-qualified (e.g.
  // "openrouter/xiaomi/mimo-v2.5-pro"), so the exact lookups above miss. Match
  // any key whose path suffix equals the bare model. When several providers
  // expose the same model, pick the lexicographically smallest key so the
  // resolved price is deterministic and independent of JSON ordering. Runs
  // AFTER curated alias/fuzzy so e.g. Cursor's "auto" still resolves to
  // composer-1 rather than a LiteLLM "*/auto" entry.
  if (litellmIndex) {
    const suffix = "/" + lower;
    const candidates = litellmIndex.bareSuffixMap.get(suffix);
    if (candidates && candidates.length) {
      return { hit: true, source: "litellm:prefix-strip", value: litellm[candidates[0]] };
    }
  }

  // 6. Antigravity legacy sibling. Exact 3.x pricing wins above; only a miss
  // falls back to the 2.5-generation SKU the fork used before LiteLLM carried
  // generation-specific rates. This runs before the reverse-substring scan so
  // an unknown -lite variant cannot inherit the full Flash price.
  if (sourceKey === "antigravity" && litellm) {
    const legacyKey = /^gemini-3\.\d+-flash-lite/.test(lower)
      ? "gemini-2.5-flash-lite"
      : /^gemini-3\.\d+-flash/.test(lower)
        ? "gemini-2.5-flash"
        : /^gemini-3\.\d+-pro/.test(lower)
          ? "gemini-2.5-pro"
          : null;
    if (legacyKey && litellm[legacyKey]) {
      return { hit: true, source: "litellm:antigravity-legacy-alias", value: litellm[legacyKey] };
    }
  }

  // 7. LiteLLM reverse substring (longest-key first)
  if (litellmIndex) {
    const inputHasHealthcare = lowerHasHealthcare || dotHasHealthcare;
    for (const { key, keyLower, hasHealthcare } of litellmIndex.sortedEntries) {
      if (inputHasHealthcare && !hasHealthcare) continue;
      // Only accept if model is a superset of key (model contains key), to
      // avoid e.g. "gpt-5" matching "gpt-5-pro" in the wrong direction.
      if (lower.includes(keyLower) || (dotForm && dotForm.includes(keyLower))) {
        return { hit: true, source: "litellm:fuzzy", value: litellm[key] };
      }
    }
  }

  return { hit: false, source: "miss", value: null };
}

// Convert one LiteLLM entry (per-token) to internal per-million USD shape.
// Missing fields stay missing — callers default with `(pricing.x || 0)`.
//
// Why the round: floating-point math means 1e-7 * 1e6 = 0.09999999999999999.
// Rounding to 10 significant decimals ($0.0000000001 / MTok) is well below
// any realistic price step but cleans up the printed/asserted numbers.
function roundToTenDecimals(n) {
  return Math.round(n * 1e10) / 1e10;
}

function convertLitellmEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  const out = {};
  if (typeof entry.input_cost_per_token === "number") {
    out.input = roundToTenDecimals(entry.input_cost_per_token * 1_000_000);
  }
  if (typeof entry.output_cost_per_token === "number") {
    out.output = roundToTenDecimals(entry.output_cost_per_token * 1_000_000);
  }
  if (typeof entry.cache_read_input_token_cost === "number") {
    out.cache_read = roundToTenDecimals(entry.cache_read_input_token_cost * 1_000_000);
  }
  if (typeof entry.cache_creation_input_token_cost === "number") {
    out.cache_write = roundToTenDecimals(entry.cache_creation_input_token_cost * 1_000_000);
  }
  return Object.keys(out).length ? out : null;
}

// Build a per-million-USD map from a LiteLLM raw map (or seed snapshot which
// uses the same field names). Skips meta keys starting with "_".
function buildLitellmPerMillionMap(rawData) {
  if (!rawData || typeof rawData !== "object") return {};
  const out = {};
  for (const [name, entry] of Object.entries(rawData)) {
    if (name.startsWith("_")) continue;
    const converted = convertLitellmEntry(entry);
    if (converted) out[name] = converted;
  }
  return out;
}

module.exports = {
  lookupPricing,
  stripReasoningSuffix,
  normalizeAntigravityModel,
  normalizeIFlytekMaasModel,
  normalizeQoderCnModel,
  normalizeTraeCnModel,
  normalizeClaudeModel,
  normalizeCursorModel,
  normalizeZedModel,
  convertLitellmEntry,
  buildLitellmPerMillionMap,
};
