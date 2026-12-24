# New Model Official Pricing Verification Audit (2026-12-24)

> **Status**: Draft decision-ready audit only — **no pricing code, curated JSON, or Edge mirrors were modified**.  
> Per repository governance (`AGENTS.md`), adding or updating model pricing, aliases, cache rates, or Edge mirrors requires explicit owner approval after reviewing official vendor sources and local queue reconciliation.

---

## 1. Scope & Governance Rules

- **Base commit**: `a5851145dca068652ef571e784cfcb7b44e1b985` (`main`, `v1.63.6`).
- **Upstream PRs audited** (`xiufengsun/TokenTracker`):
  - `#1318` (`a4f93d30`) — Google Gemini Helium Standard rates
  - `#1319` (`e993d1a6`) — Z.AI GLM-5.4 & GLM-5.3-FlashX rates
  - `#1320` (`03919eec`) — `Gemini4Helium` alias for Gemini Helium
  - `#1323` (`5ad11b29`) — StepFun `step-5` & `step-5-preview` rates
  - `#1324` (`20dec409`) — Xiaomi MiMo V2.6 (`pro`, `flash`, `pro-ultraspeed`) rates
  - `#1326` (`10c02c72`) — Claude Opus 5.5 Fast, Fable 5.1, Opus 5.6, Opus 5.6 Fast, Sonnet 5.6, GPT-6.3 Astra Law
  - `#1330` (`82b263e3`) — Kimi K3.2 Flash & OpenAI Cyber (`gpt-6.2-cyber`, `gpt-6-cyber`, `gpt-5.6-cyber`)
- **Non-negotiable fork policies**:
  1. Upstream's `-free` zero-price fallback rule remains **rejected**; a model suffix alone never establishes free billing.
  2. Subscription/flat-rate plans (GLM Coding Plan, Step Plan, Xiaomi Token Plan, Kimi consumer/coding plans) stay isolated from pay-as-you-go API rates.
  3. Existing `source` attribution is preserved when adding or adjusting pricing entries.
  4. Unverified or conflicting sub-fields remain **`UNKNOWN`** — never guessed from sibling models or third-party aggregators.
  5. This fork maintains **8** byte-identical Edge pricing copies (`test/edge-pricing-parity.test.js` + `npm run check:edge-generated`), not 5 as in upstream.

---

## 2. Per-SKU Owner Decision Sheet (USD per 1M Tokens, unless noted)

### 2.1 Tier 1 — Verified Official Rates Ready for Owner Decision

| # | Canonical ID & Aliases | Channel / Official Table | Currency & Effective / Promo | Input | Output | Cache Read | Cache Write | Reasoning / Special Semantics | Local Resolution & Queue Impact | Decision |
|---:|---|---|---|---:|---:|---:|---:|---|---|---|
| 1 | `gemini-helium`, `gemini-4-helium`, `Gemini4Helium` (`-control`/`-tiered`/effort suffixes) | Google Gemini Developer API (`https://ai.google.dev/gemini-api/docs/pricing`) | USD; Standard paid tier (Batch 50% off; free tier exists separately) | `1.50` | `7.50` | `0.075` | `0` | Implicit cache only (min 4,096 tok, 95% off); explicit cache unsupported. Official output rate covers thinking tokens; local `antigravity` rows store `output_tokens` and `reasoning_output_tokens` **disjointly** (see §4). | `unpriced` (`$0`) → **61 local rows**, `+$115.55` | `[ ] Approve` / `[ ] Defer` / `[ ] Reject` |
| 2 | `glm-5.4` (case-insensitive) | Z.AI Developer API (`https://docs.z.ai/guides/overview/pricing`) | USD; **Cached input storage: limited-time free** (no published expiry) | `1.40` | `4.40` | `0.26` | `0` | 1M context / 128K max output. Matches GLM-5.3 rate tier. | `curated:fuzzy` (`glm-5`: `1 / 3.2 / 0.2 / 0`) → **67 local rows**, `+$53.28` | `[ ] Approve` / `[ ] Defer` / `[ ] Reject` |
| 3 | `glm-5.3-flashx`, `glm-5.3-flashx-legal` | Z.AI Developer API (`https://docs.z.ai/guides/overview/pricing`) | USD; **Cached input storage: limited-time free** (no published expiry) | `0.37` | `1.25` | `0.075` | `0` | High-speed FlashX variant (up to 200 tok/s). Does NOT affect standard `glm-5.3-flash` (`425` local rows unaffected). | `curated:fuzzy` (`glm-5.3-flash`: `0.15 / 0.5 / 0.03 / 0`) → 0 local rows | `[ ] Approve` / `[ ] Defer` / `[ ] Reject` |
| 4 | `step-5` | StepFun Open Platform (`https://platform.stepfun.ai/docs/en/pricing/details`) | USD; active | `1.00` | `2.70` | `0.10` | `1.00` | Auto prompt cache >256 tok. Cache-miss input includes cache write (`cache_write = input`). Output includes reasoning tokens. | `unpriced` (`$0`) → 0 local rows | `[ ] Approve` / `[ ] Defer` / `[ ] Reject` |
| 5 | `step-5-preview` | StepFun Open Platform (`https://platform.stepfun.ai/docs/en/pricing/details`) | USD; active | `1.00` | `2.70` | `0.10` | `1.00` | **Drift correction**: local curated & Edge carry stale `cache_read: 0.05` vs official `0.10` (10% of input). | `curated:exact` (`1 / 2.7 / 0.05 / 1`) → 0 local rows | `[ ] Approve` / `[ ] Defer` / `[ ] Reject` |
| 6 | `mimo-v2.6-pro` | Xiaomi MiMo Open Platform (`https://platform.xiaomimimo.com`) | Overseas **USD** (`¥3.00 / ¥6.00 / ¥0.025` RMB mainland); **Cache write: limited-time free** | `0.435` | `0.87` | `0.0036` | `0` | Real-time API (Batch is 50% off: `$0.2175 / $0.435 / $0.0018`). **Drift**: Edge currently has `0.8×` older rate (`0.348 / 0.696 / 0.00288 / 0`). | Local `unpriced`; Edge `0.8×` drift → 0 local rows | `[ ] Approve` / `[ ] Defer` / `[ ] Reject` |
| 7 | `mimo-v2.6-flash` | Xiaomi MiMo Open Platform (`https://platform.xiaomimimo.com`) | Overseas **USD** (`¥1.00 / ¥2.00 / ¥0.02` RMB mainland); **Cache write: limited-time free** | `0.14` | `0.28` | `0.0028` | `0` | Real-time API (Batch 50% off). **Drift**: local curated charges `cache_write: 0.14` vs limited-time free `0`. | `curated:exact` (`0.14 / 0.28 / 0.0028 / 0.14`) → 0 local rows | `[ ] Approve` / `[ ] Defer` / `[ ] Reject` |
| 8 | `mimo-v2.6-pro-ultraspeed` | Xiaomi MiMo Open Platform (`https://platform.xiaomimimo.com`) | Overseas **USD** (`¥30.00 / ¥60.00 / ¥0.25` RMB mainland); **Cache write: limited-time free** | `4.35` | `8.70` | `0.036` | `0` | 10× Pro realtime tier; Batch API not supported. | `unpriced` (`$0`) → 0 local rows | `[ ] Approve` / `[ ] Defer` / `[ ] Reject` |
| 9 | `claude-opus-5-5-fast` (dot/dash, prefixes) | Anthropic Claude API (`https://platform.claude.com/docs/en/about-claude/pricing`) | USD; active (`speed: "fast"` = 2× standard across full context) | `8.00` | `40.00` | `0.40` *(derived 2×)* | `10.00` *(derived 2×, 5m)* | 1h cache write (derived 2×): `$16.00`. Incompatible with Batch & Priority tier. | `curated:exact-dot` (`4 / 20 / 0.2 / 5`) → under-priced 2×; 0 local rows | `[ ] Approve` / `[ ] Defer` / `[ ] Reject` |
| 10 | `claude-fable-5-1` (dot/dash, prefixes) | Anthropic Claude API (`https://platform.claude.com/docs/en/about-claude/pricing`) | USD; active | `10.00` | `50.00` | `0.25` | `12.50` *(5m)* | 1h cache write: `$20.00` (2× input); cache read 0.025× input. | `unpriced` (`$0`) → 0 local rows | `[ ] Approve` / `[ ] Defer` / `[ ] Reject` |
| 11 | `claude-opus-5-6` (dot/dash, prefixes) | Anthropic Claude API (`https://platform.claude.com/docs/en/about-claude/pricing`) | USD; active | `4.00` | `20.00` | `0.20` | `5.00` *(5m)* | 1h cache write: `$8.00` (2× input); cache read 0.05× input. Same tier as Opus 5.5. | `curated:fuzzy` (`5 / 25 / 0.5 / 6.25`) → over-priced; 0 local rows | `[ ] Approve` / `[ ] Defer` / `[ ] Reject` |
| 12 | `claude-opus-5-6-fast` (dot/dash, prefixes) | Anthropic Claude API (`https://platform.claude.com/docs/en/about-claude/pricing`) | USD; active (`speed: "fast"` = 2× standard) | `8.00` | `40.00` | `0.40` *(derived 2×)* | `10.00` *(derived 2×, 5m)* | 1h cache write (derived 2×): `$16.00`. Incompatible with Batch & Priority tier. | `curated:fuzzy` (`5 / 25 / 0.5 / 6.25`) → mis-priced; 0 local rows | `[ ] Approve` / `[ ] Defer` / `[ ] Reject` |
| 13 | `claude-sonnet-5-6` (dot/dash, prefixes) | Anthropic Claude API (`https://platform.claude.com/docs/en/about-claude/pricing`) | USD; active | `2.00` | `10.00` | `0.10` | `2.50` *(5m)* | 1h cache write: `$4.00` (2× input); cache read 0.05× input. | 0 local rows; verify local fallback before adding | `[ ] Approve` / `[ ] Defer` / `[ ] Reject` |

### 2.2 Tier 2 — Hold Pending Official Confirmation (Unverified Fields Kept `UNKNOWN`)

| # | Canonical ID & Aliases | Channel / Official Status | Currency & Promo / Access | Input | Output | Cache Read | Cache Write | Unverified / Conflicting Fields (`UNKNOWN`) | Decision |
|---:|---|---|---|---:|---:|---:|---:|---|---|
| 14 | `gpt-6.3-astra-law` | OpenAI API (`openai.com`) + regional +10% uplift | USD; promo reported through **2027-03-31** (verify directly on official table) | `8.00` (≤272K) / `16.00` (>272K) | `40.00` (≤272K) / `60.00` (>272K) | `0.40` / `0.80` | `10.00` (≤272K) / **`UNKNOWN`** (>272K) | >272K cache write is **`UNKNOWN`**. Earlier snippet showed `$16` output / `2026-12-31` end date — confirm directly on OpenAI's official pricing table before coding. | `[ ] Defer` |
| 15 | `gpt-6.2-cyber` | OpenAI API (`openai.com`, Daybreak Red Trusted Access) | USD; gated access | `40.00` (≤272K) / `80.00` (>272K) | `200.00` (≤272K) / `300.00` (>272K) | `2.00` / `4.00` | **`UNKNOWN`** (secondary cites `$50/$100` 30m, `$100/$200` 12h) | Verify cache read/write TTL rates directly in OpenAI Daybreak pricing table. | `[ ] Defer` |
| 16 | `gpt-6-cyber` | OpenAI API (`openai.com`, Daybreak Red Trusted Access) | USD; gated access | `20.00` (≤272K) / `40.00` (>272K) | `100.00` (≤272K) / **`UNKNOWN`** (>272K) | **`UNKNOWN`** | **`UNKNOWN`** | **Direct conflict on >272K output**: OpenAI snippet returned `$200`, while upstream PR `#1330` & secondary trackers cite `$150`. Keep `UNKNOWN`. | `[ ] Defer` |
| 17 | `gpt-5.6-cyber` | OpenAI API (no direct `openai.com` table match found) | USD | **`UNKNOWN`** | **`UNKNOWN`** | **`UNKNOWN`** | **`UNKNOWN`** | Secondary (`litellm.ai` / PR `#1330`) lists `$12.50 / $75 / $1.25 / $15.63` — unverified on official OpenAI table. | `[ ] Defer` |
| 18 | `kimi-k3.2-flash`, `k3.2-flash` | Moonshot AI (`https://kimi.ai`; self-service API rollout pending) | USD; 1M context | `0.30` | `1.20` | `0.006` | **`UNKNOWN`** (secondary cites `$0.30` 5m / `$0.60` 1h) | Official self-service `platform.moonshot.ai` / `.cn` cache-write policy not yet published directly; keep `cache_write` as **`UNKNOWN`**. | `[ ] Defer` |

---

## 3. Tier 1 Special Callouts (Risk & Historical Applicability)

1. **Temporary-Free Sub-Rates (Set Review Date!)**:
   - `mimo-v2.6-pro`, `mimo-v2.6-flash`, `mimo-v2.6-pro-ultraspeed`: `cache_write` is **limited-time free (`$0`)** per Xiaomi MiMo docs; no fixed end date published. Track a periodic re-check so billing switches on cleanly when the promo ends.
   - `glm-5.4`, `glm-5.3-flashx`: **cached input storage** is **limited-time free** per Z.AI docs; no fixed end date published.
2. **Derived Fast-Mode Cache Multipliers**:
   - Anthropic documents `speed: "fast"` as a **2× multiplier** on standard input and output across full context. The cache read (`$0.40`) and 5m cache write (`$10.00`) values for `claude-opus-5-5-fast` and `claude-opus-5-6-fast` (and 1h write `$16.00`) are **derived as `2×` standard** rather than independently listed lines on every table — flag clearly in code comments if approved.
3. **Historical Re-Pricing Behavior**:
   - `curated-overrides.json` applies at **read/re-price time** without date versioning. Updating drifted entries (`step-5-preview`, `mimo-v2.6-pro`, `mimo-v2.6-flash`, `claude-opus-5-5-fast`, `claude-opus-5-6`, `claude-opus-5-6-fast`, and `glm-5.4`) will immediately change displayed historical USD estimates for existing local rows on next read (while leaving raw token counts and `source` attribution intact).
   - Specifically, for the owner's local machine, only `gemini-4-helium` and `glm-5.4` / `GLM-5.4` currently have rows in `queue.jsonl` (see §5).

---

## 4. Verified Gemini Helium `reasoning_output_tokens` vs `output_tokens` Semantics

Previous drafts asked whether billing `reasoning_output_tokens` separately for `antigravity::gemini-4-helium` would double-count thinking tokens. **Verified directly from source code and real local queue rows (read-only, zero prompt content read)**:

1. **Official Google Gemini Pricing (`ai.google.dev`)**: Output rate (`$7.50 / 1M`) covers both text output tokens and thinking tokens.
2. **Antigravity Adapter Stores Them Strictly Disjointly** (`src/lib/rollout/adapters/antigravity.js`):
   - **Conversation DB path** (lines `552-562`, `924-936`): `reasoning = Math.min(dbTurn.reasoningOutput || 0, dbTurn.outputTokens)` and **`output = Math.max(0, dbTurn.outputTokens - reasoning)`**. `total_tokens = uncached + cached + cache_creation + output + reasoning`.
   - **Transcript fallback path** (lines `953-960`): `outputTokens` counts `content + tool_calls`; `reasoningTokens` counts `thinking` separately. `total_tokens = inputDelta + outputTokens + reasoningTokens`.
3. **Pricing Engine Charges Both Once** (`src/lib/pricing/index.js:328-355`):
   - `antigravity` is intentionally **NOT** in `reasoningIncludedInOutput` (unlike `codex`, `trae-cn`, `cline`, `omo`, etc.).
   - Therefore `computeRowCost()` computes `output_tokens * 7.50 + reasoning_output_tokens * 7.50`, which bills every thinking token **exactly once** with **zero double-counting**!
4. **Empirical Verification on Local Queue Snapshot (`2026-12-24`)**:
   - Across `60/60` initial audited `antigravity::gemini-4-helium` rows: `input + output + reasoning + cache_read + cache_write === total_tokens` held on **`60/60` (100%)**, and **`3` rows had `reasoning_output_tokens > output_tokens`**, proving beyond doubt that `reasoning_output_tokens` is NOT a subset of `output_tokens`.
   - **Action required when `#80` is approved**: Do **NOT** add `antigravity` to `reasoningIncludedInOutput`. Adding `gemini-4-helium` rates alone yields exact official cost!

---

## 5. Anonymized Local Queue Reconciliation (Refreshed `2026-12-24T02:17:01Z`)

Read-only scan of the local usage queue (`4,124` rows, `43` distinct `source::model` pairs; zero prompts, responses, or conversation titles read). Only candidate models with actual local rows are listed below (all other audited SKUs currently have `0` rows locally):

| `source::model` | Rows | Input Tok | Output Tok | Reasoning Tok | Cache Read Tok | Current Local Cost (USD) | Projected Cost *excl.* Reasoning | Projected Official Cost *incl.* Reasoning | Delta vs Current (USD) | Root Cause |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `antigravity::gemini-4-helium` | `61` | `43,377,177` | `1,789,032` | `595,732` | `434,709,674` | `$0.000000` | `$111.086731` | **`$115.554721`** | **`+$115.554721`** | Missing `gemini-helium` / `gemini-4-helium` entry (`unpriced`) |
| `zcode::GLM-5.4` | `63` | `12,259,274` | `3,488,068` | `0` | `721,468,608` | `$167.714813` | `$220.092321` | **`$220.092321`** | **`+$52.377508`** | Fuzzy fallback to `glm-5` (`1 / 3.2 / 0.2`) |
| `zcode::glm-5.4` | `4` | `937,323` | `31,581` | `0` | `8,178,240` | `$2.674030` | `$3.577551` | **`$3.577551`** | **`+$0.903521`** | Fuzzy fallback to `glm-5` (`1 / 3.2 / 0.2`) |
| **Combined candidate delta** | **`128`** | **`56,573,774`** | **`5,308,681`** | **`595,732`** | **`1,164,356,522`** | **`$170.388843`** | `$334.756603` | **`$339.224593`** | **`+$168.835750`** | **Under-reported by `$168.84` (`-49.8%`)** |

*Breakdown for `antigravity::gemini-4-helium` (`61` rows): input `$65.07` + output `$13.42` + reasoning `$4.47` + cache read `$32.60` = **`$115.55`** (`+$4.47` from reasoning vs earlier draft that omitted reasoning!).*  
*Standard `glm-5.3-flash` (`425` rows) and `glm-5.3` (`9` rows) are unaffected by `glm-5.3-flashx`.*

---

## 6. Edge 8-Copy Parity Requirement (Once Approved)

Any approved pricing implementation PR MUST update:
1. `src/lib/pricing/curated-overrides.json` + `src/lib/pricing/matcher.js`
2. Canonical Edge source: `dashboard/edge-patches/tokentracker-leaderboard-refresh.ts`
3. All **7** Edge mirrors byte-identically:
   - `tokentracker-account-daily.ts`
   - `tokentracker-account-summary.ts`
   - `tokentracker-account-model-breakdown.ts`
   - `tokentracker-account-heatmap.ts`
   - `tokentracker-account-monthly.ts`
   - `tokentracker-account-hourly.ts`
   - `tokentracker-leaderboard-profile.ts`
4. Verify with `node --test test/edge-pricing-parity.test.js`, `npm run check:edge-generated`, and `npm run validate:fast` (never hand-edit generated `supabase/functions/**` mirrors).
