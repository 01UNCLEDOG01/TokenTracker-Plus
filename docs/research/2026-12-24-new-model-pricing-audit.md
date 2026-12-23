# New Model Official Pricing Verification Audit (2026-12-24)

> **Status**: Research & verification audit only — **no pricing code was modified**.  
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
  2. Subscription/flat-rate plans (e.g., GLM Coding Plan, Step Plan, Xiaomi Token Plan, Kimi consumer/coding plans) stay isolated from pay-as-you-go API rates.
  3. Source attribution stays unchanged when adding pricing entries.
  4. Unverified or conflicting sub-fields are marked **`UNKNOWN`** — never guessed from sibling models or third-party aggregators.
  5. Note on Edge parity: this fork maintains **8** byte-identical Edge pricing copies (not 5 as in upstream), verified by `test/edge-pricing-parity.test.js` and `npm run check:edge-generated`.

---

## 2. Master Pricing Matrix (USD per 1M Tokens)

| # | Upstream PR | Canonical Model ID & Known Aliases | Current Local Resolution | Verification Status | Input | Output | Cache Read | Cache Write | Special Tiers / Notes |
|---:|---|---|---|---|---:|---:|---:|---:|---|
| 1 | `#1318`, `#1320` | `gemini-helium`, `gemini-4-helium`, `Gemini4Helium` (plus `-control`/`-tiered`/effort suffixes) | `unpriced` (`$0`) | **VERIFIED** | `1.50` | `7.50` | `0.075` | `0` | Implicit caching only (min 4,096 tokens; 95% discount); explicit caching unsupported; output includes thinking tokens |
| 2 | `#1319` | `glm-5.4` (case-insensitive) | `curated:fuzzy` (`glm-5`: `1 / 3.2 / 0.2 / 0`) | **VERIFIED** | `1.40` | `4.40` | `0.26` | `0` | Cached input storage limited-time free; local queue currently under-priced |
| 3 | `#1319` | `glm-5.3-flashx`, `glm-5.3-flashx-legal` | `curated:fuzzy` (`glm-5.3-flash`: `0.15 / 0.5 / 0.03 / 0`) | **VERIFIED** | `0.37` | `1.25` | `0.075` | `0` | Cached input storage limited-time free; high-speed variant |
| 4 | `#1323` | `step-5` | `unpriced` (`$0`) | **VERIFIED** | `1.00` | `2.70` | `0.10` | `1.00` | Cache-miss input includes cache write (`cache_write = input`); output includes reasoning |
| 5 | `#1323` | `step-5-preview` | `curated:exact` (`1 / 2.7 / 0.05 / 1`) — **drift** | **VERIFIED** | `1.00` | `2.70` | `0.10` | `1.00` | Local curated & Edge currently carry stale `cache_read: 0.05` (vs official `0.10`) |
| 6 | `#1324` | `mimo-v2.6-pro` | Local: `unpriced`; Edge: `0.348 / 0.696 / 0.00288 / 0` — **drift** | **VERIFIED** | `0.435` | `0.87` | `0.0036` | `0` | Cache write limited-time free; Edge carries an older discounted rate (`0.8×`) |
| 7 | `#1324` | `mimo-v2.6-flash` | `curated:exact` (`0.14 / 0.28 / 0.0028 / 0.14`) — **drift** | **VERIFIED** | `0.14` | `0.28` | `0.0028` | `0` | Local curated currently charges `cache_write: 0.14` vs official limited-time free (`0`) |
| 8 | `#1324` | `mimo-v2.6-pro-ultraspeed` | `unpriced` (`$0`) | **VERIFIED** | `4.35` | `8.70` | `0.036` | `0` | 10× Pro realtime tier; cache write limited-time free; Batch API excluded |
| 9 | `#1326` | `claude-opus-5-5-fast` (dot/dash, channel prefixes) | `curated:exact-dot` (`4 / 20 / 0.2 / 5`) — **under-priced 2×** | **VERIFIED** | `8.00` | `40.00` | `0.40` (derived 2×) | `10.00` (derived 2×, 5m) | Base Fast 2× `$8/$40` confirmed on Anthropic/Claude docs; confirm 1h write (`$16`) if tracked |
| 10 | `#1326` | `claude-fable-5-1` (dot/dash, channel prefixes) | `unpriced` (`$0`) | **VERIFIED** | `10.00` | `50.00` | `0.25` | `12.50` (5m) | 1h cache write: `$20.00` |
| 11 | `#1326` | `claude-opus-5-6` (dot/dash, channel prefixes) | `curated:fuzzy` (`5 / 25 / 0.5 / 6.25`) — **over-priced** | **VERIFIED** | `4.00` | `20.00` | `0.20` | `5.00` (5m) | Same tier as Opus 5.5; 1h cache write: `$8.00` |
| 12 | `#1326` | `claude-opus-5-6-fast` (dot/dash, channel prefixes) | `curated:fuzzy` (`5 / 25 / 0.5 / 6.25`) — **mis-priced** | **VERIFIED** | `8.00` | `40.00` | `0.40` (derived 2×) | `10.00` (derived 2×, 5m) | Fast mode `speed: "fast"` (2× standard) confirmed; initially GCP-managed, rolling out to Claude Platform |
| 13 | `#1326` | `claude-sonnet-5-6` (dot/dash, channel prefixes) | `unpriced` (`$0`) | **VERIFIED** | `2.00` | `10.00` | `0.10` | `2.50` (5m) | 1h cache write: `$4.00` |
| 14 | `#1326` | `gpt-6.3-astra-law` | `unpriced` (`$0`) | **PARTIAL** | `8.00` (≤272K) / `16.00` (>272K) | `40.00` (≤272K) / `60.00` (>272K) | `0.40` / `0.80` (**secondary**) | `10.00` (30m, **secondary**) / `UNKNOWN` (>272K) | OpenAI official page confirms promo through **2027-03-31** and +10% regional processing uplift; `litellm.ai` reports `$8/$40/$0.40/$10` short & `$16/$60/$0.80` long. Verify direct OpenAI table before coding |
| 15 | `#1330` | `kimi-k3.2-flash`, `k3.2-flash` | `kimi-k3.2-flash`: `curated:fuzzy` (`3 / 15 / 0.3 / 0`) — **10× over-priced**; `k3.2-flash`: `unpriced` | **PARTIAL** | `0.30` | `1.20` | `0.006` | `UNKNOWN` (`0.30` 5m / `0.60` 1h in secondary launch trackers only) | Core `$0.30 / $1.20 / $0.006` (98% cache-read discount) confirmed via `kimi.ai`; public pay-as-you-go API cache-write policy on `platform.moonshot.ai` / `platform.moonshot.cn` pending rollout confirmation |
| 16 | `#1330` | `gpt-6.2-cyber` | `unpriced` (`$0`) | **PARTIAL** | `40.00` (≤272K) / `80.00` (>272K) | `200.00` (≤272K) / `300.00` (>272K) | `2.00` / `4.00` (**secondary**) | `UNKNOWN` (`50`/`100` 30m on secondary tracker only) | Trusted Access (Daybreak Red). Core short/long I/O confirmed on OpenAI; cache-read/write & 12h tier require direct official page read |
| 17 | `#1330` | `gpt-6-cyber` | `curated:exact` (`20 / 100 / 2 / 25`, no long tier) | **PARTIAL** | `20.00` (≤272K) / `40.00` (>272K) | `100.00` (≤272K) / **`UNKNOWN` (conflict: `$150` vs `$200`)** | `2.00` / `4.00` | `25.00` / `50.00` (secondary on long tier) | Latest `openai.com` search returned `$40/$200` >272K, conflicting with `$40/$150` (upstream PR `#1330` & secondary trackers) and an earlier `$40/$40` snippet. **Hold >272K tier until direct manual table check** |
| 18 | `#1330` | `gpt-5.6-cyber` | `curated:fuzzy` (`4 / 20 / 0.4 / 5`) — **under-priced** | **PARTIAL** | `12.50` | `75.00` | `1.25` (**secondary**) | `15.625` (**secondary**, rounded `15.63` on OpenRouter) | No direct `openai.com` table hit in targeted search; no long-context tier published. Hold pending direct official table check |

---

## 3. Per-Vendor Evidence Notes

### 3.1 Google — Gemini Helium (`gemini-helium`, `gemini-4-helium`, `Gemini4Helium`)
- **Primary sources**: `https://ai.google.dev/gemini-api/docs/pricing`, `https://ai.google.dev/gemini-api/docs/models/gemini-helium`
- **Key facts**: Unified 1M-token context window, flat Standard paid-tier rate (`$1.50` input / `$7.50` output per MTok, including thinking tokens). Context caching is **implicit only** (`$0.075/MTok`, 95% discount, 4,096-token minimum, zero storage fee); explicit `cachedContents` is unsupported, so `cache_write = 0`.
- **Alias coverage**: Upstream `#1320` notes `Gemini4Helium` and hyphenated variants (`gemini-4-helium`, `gemini-4helium`, `gemini4-helium`). Local queue already emits `antigravity::gemini-4-helium`.

### 3.2 Z.AI — GLM-5.4 & GLM-5.3-FlashX
- **Primary source**: `https://docs.z.ai`
- **Key facts**:
  - `glm-5.4`: `$1.40` input / `$0.26` cached input / `$4.40` output per MTok; cached input storage limited-time free.
  - `glm-5.3-flashx` (and `-legal`): `$0.37` input / `$0.075` cached input / `$1.25` output per MTok; cached input storage limited-time free.
- **Channel isolation**: Z.AI's GLM Coding Plan (`$18+/mo`) is a separate subscription product; do not conflate with pay-as-you-go API rates.
- **Caution**: Currently, `glm-5.4` silently falls back to `curated:fuzzy` (`glm-5`: `$1 / $3.20 / $0.20`) and `glm-5.3-flashx` falls back to `glm-5.3-flash` (`$0.15 / $0.50 / $0.03`).

### 3.3 StepFun — `step-5` & `step-5-preview`
- **Primary sources**: `https://platform.stepfun.ai/docs/en/guides/pricing/details.md`, `https://platform.stepfun.com/docs/zh/guides/pricing/details.md`
- **Key facts**: Both SKUs are `$1.00` input (cache miss, **includes cache write**) / `$0.10` cache hit / `$2.70` output (includes reasoning).
- **Local drift**: `curated-overrides.json` and Edge currently carry `cache_read: 0.05` for `step-5-preview` (from an older `2026-10-13` read) and miss `step-5` entirely.
- **Channel isolation**: Step Plan (`Plus` `$9.99/mo`, `Pro` `$29/mo`, `Max` `$59/mo`) uses M-Credits and is separate from API rates.

### 3.4 Xiaomi MiMo — V2.6 Series
- **Primary sources**: `https://mimo.mi.com/docs/en-US/pricing`, `https://mimo.mi.com/docs/zh-CN/pricing`
- **Key facts**:
  - Overseas USD realtime API: `mimo-v2.6-pro` (`$0.435 / $0.87 / $0.0036`), `mimo-v2.6-flash` (`$0.14 / $0.28 / $0.0028`), `mimo-v2.6-pro-ultraspeed` (`$4.35 / $8.70 / $0.036`).
  - Prompt caching write is **limited-time free** (`cache_write = 0`).
  - Batch API is half-price (`pro`: `$0.2175 / $0.435 / $0.0018`; `flash`: `$0.07 / $0.14 / $0.0014`) — keep separate from realtime rates.
- **Local drift**:
  - `mimo-v2.6-pro` is missing from `curated-overrides.json`, while Edge carries `{ input: 0.348, output: 0.696, cache_read: 0.00288, cache_write: 0 }` (exact `0.8×` of current official rates, matching Token Plan's 0.8× night discount rather than standard realtime pay-as-you-go).
  - `mimo-v2.6-flash` in `curated-overrides.json` currently charges `cache_write: 0.14` instead of `0`.

### 3.5 Anthropic — Claude Opus 5.5 Fast, Fable 5.1, Opus 5.6, Opus 5.6 Fast, Sonnet 5.6
- **Primary sources**: `https://platform.claude.com`, `https://www.anthropic.com`
- **Key facts**:
  - `claude-opus-5-6`: `$4 / $20`, cache read `$0.20`, 5m write `$5`, 1h write `$8` (same tier as Opus 5.5).
  - `claude-sonnet-5-6`: `$2 / $10`, cache read `$0.10`, 5m write `$2.50`, 1h write `$4`.
  - `claude-fable-5-1`: `$10 / $50`, cache read `$0.25`, 5m write `$12.50`, 1h write `$20`.
  - Fast mode (`speed: "fast"` on Opus 5.5 / 5.6): **2× standard** (`$8 / $40` I/O; caching multipliers apply on top).
- **Important local risk**: `claude-opus-5-6` and `claude-opus-5-6-fast` currently hit `curated:fuzzy` at `$5 / $25 / $0.50 / $6.25` (over-pricing standard 5.6 and under-pricing fast 5.6), and `claude-opus-5-5-fast` hits `curated:exact-dot` at standard Opus 5.5 rates (`$4 / $20`).

### 3.6 OpenAI — GPT-6.3 Astra Law & Cyber Series
- **Primary source**: `https://openai.com` / OpenAI API pricing page (Daybreak Red Trusted Access for Cyber models).
- **Evidence update (2026-12-24 follow-up search)**:
  - `gpt-6.3-astra-law`: `openai.com` confirms promotional pricing through **March 31, 2027** and **+10% regional processing uplift**. Secondary catalog `litellm.ai` confirms `$8 / $40 / $0.40 / $10` (≤272K) and `$16 / $60 / $0.80` (>272K; long-context cache write remains **`UNKNOWN`**). Earlier snippet showing `$16` output / `2026-12-31` end date is inconsistent with the latest `openai.com` + `litellm.ai` match — still verify directly in the OpenAI table before coding.
  - `gpt-6.2-cyber`: `openai.com` confirms short/long I/O (`$40 / $200` and `$80 / $300`, Daybreak Red Trusted Access). Cache read (`$2 / $4`) and cache write (`$50 / $100` 30m, `$100 / $200` 12h) appear only on secondary trackers — keep `cache_write` marked **`UNKNOWN`** until verified directly.
  - `gpt-6-cyber`: short `$20 / $100` already in `curated-overrides.json`; **explicit conflict on >272K long-context output**: latest `openai.com` search returned **`$40 / $200`**, whereas upstream PR `#1330` and secondary trackers report **`$40 / $150`** (and an earlier snippet showed `$40 / $40`). Mark >272K output **`UNKNOWN`** until manual inspection of the official OpenAI pricing table.
  - `gpt-5.6-cyber`: no direct `openai.com` pricing table match returned in targeted search; `$12.50 / $75 / $1.25 / $15.625` remains secondary-only (OpenRouter / upstream PR `#1330`).

### 3.7 Moonshot — Kimi K3.2 Flash (`kimi-k3.2-flash`, `k3.2-flash`)
- **Primary sources**: `https://kimi.ai`, `https://kimi.com` (`platform.moonshot.ai` / `platform.moonshot.cn` API rollout pending).
- **Key facts**: `$0.30` uncached input / `$0.006` cached input (98% discount) / `$1.20` output per MTok (1M-token context window; available on Kimi.ai, Kimi Work, and Kimi Code).
- **Unverified field (`UNKNOWN`)**: `cache_write` (`$0.30` 5m / `$0.60` 1h) still appears only in secondary launch coverage (`af.net`, `apidog.com`); standalone pay-as-you-go API cache-write policy on `platform.moonshot.ai` / `platform.moonshot.cn` has not yet been confirmed directly. Leave `cache_write` as **`UNKNOWN`**.

---

## 4. Anonymized Local Queue Reconciliation

Read-only scan of the local usage queue (`4,066` rows, `43` distinct `source::model` pairs; zero prompts or conversation contents read). Only candidate models with actual local rows are listed below (all other audited models currently have `0` rows locally):

| `source::model` | Rows | Input Tokens | Output Tokens | Cache Read Tokens | Current Local Cost (USD) | Projected Official Cost (USD) | Delta (USD) | Root Cause |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| `antigravity::gemini-4-helium` | `54` | `38,301,334` | `1,438,863` | `342,155,020` | `$0.000000` | `$93.905100` | `+$93.905100` | Missing `gemini-helium` / `gemini-4-helium` entry (`unpriced`) |
| `zcode::GLM-5.4` | `63` | `12,259,274` | `3,488,068` | `721,468,608` | `$167.714813` | `$220.092321` | `+$52.377508` | Fuzzy fallback to `glm-5` (`1 / 3.2 / 0.2`) |
| `zcode::glm-5.4` | `4` | `937,323` | `31,581` | `8,178,240` | `$2.674030` | `$3.577551` | `+$0.903521` | Fuzzy fallback to `glm-5` (`1 / 3.2 / 0.2`) |
| **Combined candidate delta** | **`121`** | **`51,497,931`** | **`4,958,512`** | **`1,071,801,868`** | **`$170.388843`** | **`$317.574972`** | **`+$147.186129`** | **Under-reported by `$147.19` (`-46.3%`)** |

*Note: `antigravity::gemini-4-helium` carries `382,710` `reasoning_output_tokens`; per Google's Gemini pricing documentation, output tokens include thinking tokens — verify whether Antigravity reports `reasoning_output_tokens` as a subset of `output_tokens` before adding to `computeRowCost()` so reasoning is not double-billed.*  
*Note: Local queue also holds `425` `glm-5.3-flash` rows (`zcode` 359, `dsh` 40, `agent2api` 26) and `9` `zcode::GLM-5.3` rows, which are standard `GLM-5.3` / `GLM-5.3-Flash` (not `FlashX`) and are unaffected.*

---

## 5. Implementation Checklist (Pending Owner Approval)

### Tier 1 — Ready for Owner Sign-Off (`VERIFIED`)
1. `gemini-helium` / `gemini-4-helium` / `Gemini4Helium` (+ `antigravity` reasoning subset verification!)
2. `glm-5.4` and `glm-5.3-flashx` / `glm-5.3-flashx-legal`
3. `step-5` (new) + `step-5-preview` (`cache_read: 0.05` → `0.10`)
4. `mimo-v2.6-pro` (new in curated; reconcile Edge `0.8×` drift), `mimo-v2.6-flash` (`cache_write: 0.14` → `0`), `mimo-v2.6-pro-ultraspeed` (new)
5. `claude-opus-5-5-fast`, `claude-fable-5-1`, `claude-opus-5-6`, `claude-opus-5-6-fast`, `claude-sonnet-5-6`

### Tier 2 — Hold Pending Direct Official Page Verification (`PARTIAL` / `UNKNOWN`)
1. `gpt-6.3-astra-law` (resolve `$16` vs `$40/$60` output & promo end date conflict)
2. `kimi-k3.2-flash` / `k3.2-flash` (confirm official `platform.moonshot.ai` / `.cn` `cache_write` policy before replacing `glm-5`/fallback)
3. `gpt-6.2-cyber`, `gpt-6-cyber` (>272K tier), `gpt-5.6-cyber` (verify direct OpenAI table for cache read/write & >272K output)

### Edge 8-Copy Parity Requirement
Any approved pricing patch MUST update:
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
