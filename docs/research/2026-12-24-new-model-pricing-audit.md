# New Model Official Pricing Verification Audit (2026-12-24, Delivered 2026-12-26)

> **Status**: Privacy-sanitized technical audit & delivery record.
> - **Tier 1 (13 SKUs)**: Re-verified against official vendor pricing docs on `2026-12-26` and implemented in `src/lib/pricing/curated-overrides.json`, `src/lib/pricing/matcher.js`, and all **8** byte-identical Edge pricing copies (`dashboard/edge-patches/**` + generated `supabase/functions/**`).
> - **Tier 2 (5 SKUs)**: Held as **`UNKNOWN`** / deferred pending direct official rate-card confirmation and owner commercial ruling. No rates guessed or proxied from sibling models.
> - **Privacy Remediation (`2026-12-26`)**: All personal local queue row counts, token totals, USD spend figures, and machine-specific reconciliation tables have been removed. Only public official rates, code contracts, and unit-rate deltas (USD per 1M tokens) are retained.

---

## 1. Scope & Governance Rules

- **Base research commit**: `a5851145dca068652ef571e784cfcb7b44e1b985` (`main`, `v1.63.6`); re-verified and integrated on `2026-12-26`.
- **Upstream PRs audited** (`xiufengsun/TokenTracker`):
  - `#1318` (`a4f93d30`) — Google Gemini Helium Standard rates
  - `#1319` (`e993d1a6`) — Z.AI GLM-5.4 & GLM-5.3-FlashX rates
  - `#1320` (`03919eec`) — `Gemini4Helium` alias for Gemini Helium
  - `#1323` (`5ad11b29`) — StepFun `step-5` & `step-5-preview` rates
  - `#1324` (`20dec409`) — Xiaomi MiMo V2.6 (`pro`, `flash`, `pro-ultraspeed`) rates
  - `#1326` (`10c02c72`) — Claude Opus 5.5 Fast, Fable 5.1, Opus 5.6, Opus 5.6 Fast, Sonnet 5.6, GPT-6.3 Astra Law
  - `#1330` (`82b263e3`) — Kimi K3.2 Flash & OpenAI Cyber (`gpt-6.2-cyber`, `gpt-6-cyber`, `gpt-5.6-cyber`)
- **Non-negotiable fork policies**:
  1. Upstream's `-free` zero-price fallback rule remains **rejected**; a model suffix alone never establishes free billing (`mimo-v2.6-flash-free` continues to bill at the `mimo-v2.6-flash` list rate).
  2. Subscription/flat-rate plans (GLM Coding Plan, Step Plan, Xiaomi Token Plan, Kimi consumer/coding plans) stay isolated from pay-as-you-go API rates.
  3. Existing `source` attribution is preserved when adding or adjusting pricing entries.
  4. Unverified or conflicting sub-fields remain **`UNKNOWN`** — never guessed from sibling models or third-party aggregators.
  5. This fork maintains **8** byte-identical Edge pricing copies (`test/edge-pricing-parity.test.js` + `npm run check:edge-generated`).

---

## 2. Per-SKU Official Rate Table (USD per 1M Tokens)

### 2.1 Tier 1 — Re-Verified & Implemented (`2026-12-26`, 13 SKUs)

| # | Canonical ID & Aliases | Official Source | Effective / Promo Notes | Input | Output | Cache Read | Cache Write | Reasoning / Special Semantics | Status |
|---:|---|---|---|---:|---:|---:|---:|---|---|
| 1 | `gemini-4-helium`, `gemini-helium`, `Gemini4Helium` (strict `-control`/`-tiered`/effort suffixes) | Google Gemini Developer API (`https://ai.google.dev/gemini-api/docs/pricing`) | Standard paid tier (Batch/Flex 50% off) | `1.50` | `7.50` | `0.075` | `0` | Implicit cache only; explicit cache unsupported. Output rate covers thinking tokens; `antigravity` stores `output_tokens` and `reasoning_output_tokens` **disjointly** (see §4). | **Implemented** |
| 2 | `glm-5.4` (case-insensitive) | Z.AI Developer API (`https://docs.z.ai/guides/overview/pricing`) | Cached input storage: **limited-time free** | `1.40` | `4.40` | `0.26` | `0` | 1M context / 128K max output; matches GLM-5.3 tier. Must precede `glm-5` fuzzy rule. | **Implemented** |
| 3 | `glm-5.3-flashx`, `glm-5.3-flashx-legal` | Z.AI Developer API (`https://docs.z.ai/guides/overview/pricing`) | Cached input storage: **limited-time free** | `0.37` | `1.25` | `0.075` | `0` | High-speed FlashX variant. Standard `glm-5.3-flash` (`0.15 / 0.50 / 0.03`) remains unaffected. | **Implemented** |
| 4 | `step-5` | StepFun Open Platform (`https://platform.stepfun.ai/docs/en/pricing/details`) | Active | `1.00` | `2.70` | `0.10` | `1.00` | Auto prompt cache; cache-miss input includes cache write (`cache_write = input`). Output includes reasoning tokens. | **Implemented** |
| 5 | `step-5-preview` | StepFun Open Platform (`https://platform.stepfun.ai/docs/en/pricing/details`) | Active | `1.00` | `2.70` | `0.10` | `1.00` | **Drift correction**: stale `cache_read: 0.05` → official `0.10`. | **Implemented** |
| 6 | `mimo-v2.6-pro` | Xiaomi MiMo Open Platform (`https://platform.xiaomimimo.com`) | Overseas USD (`¥3.00 / ¥6.00 / ¥0.025` RMB mainland); cache write **limited-time free** | `0.435` | `0.87` | `0.0036` | `0` | **Drift correction**: local unpriced + Edge `0.8×` stale rate (`0.348 / 0.696 / 0.00288`) → official overseas rate. Batch API is 50% off. | **Implemented** |
| 7 | `mimo-v2.6-flash` | Xiaomi MiMo Open Platform (`https://platform.xiaomimimo.com`) | Overseas USD (`¥1.00 / ¥2.00 / ¥0.02` RMB mainland); cache write **limited-time free** | `0.14` | `0.28` | `0.0028` | `0` | **Drift correction**: `cache_write: 0.14` → `0` (limited-time free). `mimo-v2.6-flash-free` continues to bill this list rate. | **Implemented** |
| 8 | `mimo-v2.6-pro-ultraspeed` | Xiaomi MiMo Open Platform (`https://platform.xiaomimimo.com`) | Overseas USD (`¥30.00 / ¥60.00 / ¥0.25` RMB mainland); cache write **limited-time free** | `4.35` | `8.70` | `0.036` | `0` | 10× Pro realtime tier; Batch API not supported. Must precede `mimo-v2.6-pro`. | **Implemented** |
| 9 | `claude-opus-5-5-fast`, `claude-opus-5.5-fast` | Anthropic Claude API (`https://platform.claude.com/docs/en/about-claude/pricing`) | Active (`speed: "fast"` = 2× standard) | `8.00` | `40.00` | `0.40` *(2×)* | `10.00` *(2×, 5m)* | Matches existing `claude-opus-5-fast` & `claude-fable-5-2-fast` 2× convention; 1h write (`$16.00`) cannot fit single field. | **Implemented** |
| 10 | `claude-fable-5-1`, `claude-fable-5.1` | Anthropic Claude API (`https://platform.claude.com/docs/en/about-claude/pricing`) | Active | `10.00` | `50.00` | `0.25` | `12.50` *(5m)* | Strict Mythos/Fable guard updated to allow `claude-fable-5[.-]1` while blocking unknown continuations (`5.1.1`). | **Implemented** |
| 11 | `claude-opus-5-6`, `claude-opus-5.6` | Anthropic Claude API (`https://platform.claude.com/docs/en/about-claude/pricing`) | Active | `4.00` | `20.00` | `0.20` | `5.00` *(5m)* | Matches Opus 5.5 tier; 1h write is `$8.00`. | **Implemented** |
| 12 | `claude-opus-5-6-fast`, `claude-opus-5.6-fast` | Anthropic Claude API (`https://platform.claude.com/docs/en/about-claude/pricing`) | Active (`speed: "fast"` = 2× standard) | `8.00` | `40.00` | `0.40` *(2×)* | `10.00` *(2×, 5m)* | Matches existing 2× fast convention; 1h write (`$16.00`) cannot fit single field. | **Implemented** |
| 13 | `claude-sonnet-5-6`, `claude-sonnet-5.6` | Anthropic Claude API (`https://platform.claude.com/docs/en/about-claude/pricing`) | Active | `2.00` | `10.00` | `0.10` | `2.50` *(5m)* | Matches Sonnet 5.5 tier; 1h write is `$4.00`. | **Implemented** |

### 2.2 Tier 2 — Deferred Pending Official Rate-Card Confirmation & Owner Commercial Ruling (5 SKUs)

| # | Canonical ID & Aliases | Channel / Access | Reported Base (Non-Authoritative / Partial) | Unverified / Conflicting Fields (`UNKNOWN`) | Status |
|---:|---|---|---|---|---|
| 14 | `gpt-6.3-astra-law` | OpenAI Enterprise / Legal (restricted) | `8.00 / 40.00 / 0.40` (≤272K); `16.00 / 60.00 / 0.80` (>272K) | `>272K` cache write & promo end date unverified directly on public rate card. | **HOLD (`UNKNOWN`)** |
| 15 | `gpt-6.2-cyber` | OpenAI Daybreak Red (Trusted Access) | `40.00 / 200.00 / 2.00` (≤272K); `80.00 / 300.00 / 4.00` (>272K) | Cache write TTL rates (`30m` / `12h`) require direct Daybreak rate-card confirmation. | **HOLD (`UNKNOWN`)** |
| 16 | `gpt-6-cyber` | OpenAI Daybreak Red (Trusted Access) | Existing repo pin unchanged (`20 / 100 / 2 / 25`) | Direct conflict on `>272K` output (`$150` vs `$200`) and cache TTL tiers. | **HOLD (unchanged)** |
| 17 | `gpt-5.6-cyber` | OpenAI Daybreak Red (Trusted Access) | Secondary trackers cite `12.50 / 75.00 / 1.25 / 15.63` | No direct public utility rate-card confirmation of context tiers / cache-write TTL. | **HOLD (`UNKNOWN`)** |
| 18 | `kimi-k3.2-flash`, `k3.2-flash` | Moonshot AI (`https://kimi.ai`) | `0.30 / 1.20 / 0.006` | Self-service `platform.moonshot.*` cache-write TTL (`$0.30` 5m vs `$0.60` 1h) requires owner ruling on single-field `cache_write` policy. | **HOLD (`UNKNOWN`)** |

---

## 3. Temporary-Free Sub-Rates & Derived Multiplier Callouts

1. **Limited-time free sub-rates (periodic re-check recommended)**:
   - `mimo-v2.6-pro`, `mimo-v2.6-flash`, `mimo-v2.6-pro-ultraspeed`: `cache_write` is **limited-time free (`$0`)** per Xiaomi MiMo docs; no published end date.
   - `glm-5.4`, `glm-5.3-flashx`: **cached input storage** is **limited-time free** per Z.AI docs; no published end date.
2. **Derived Anthropic fast-mode cache multipliers**:
   - Anthropic documents `speed: "fast"` as a `2×` multiplier over standard rates. Derived cache read (`$0.40`) and 5m cache write (`$10.00`) values match the existing `claude-opus-5-fast` and `claude-fable-5-2-fast` repository convention.
3. **Read-time re-pricing**:
   - `curated-overrides.json` applies at read/re-price time without date versioning; raw token counts and `source` attribution are never mutated.

---

## 4. Verified Gemini Helium `reasoning_output_tokens` vs `output_tokens` Semantics

Verified directly from source code (zero prompt content read):

1. **Official Google Gemini Pricing (`ai.google.dev`)**: Output rate (`$7.50 / 1M`) covers both text output tokens and thinking tokens.
2. **Antigravity Adapter Stores Them Strictly Disjointly** (`src/lib/rollout/adapters/antigravity.js`):
   - **Conversation DB path**: `reasoning = Math.min(dbTurn.reasoningOutput || 0, dbTurn.outputTokens)` and `output = Math.max(0, dbTurn.outputTokens - reasoning)`.
   - **Transcript fallback path**: `outputTokens` counts `content + tool_calls`; `reasoningTokens` counts `thinking` separately.
3. **Pricing Engine Charges Both Once** (`src/lib/pricing/index.js`):
   - `antigravity` is intentionally **NOT** in `reasoningIncludedInOutput`.
   - `computeRowCost()` therefore computes `output_tokens * 7.50 + reasoning_output_tokens * 7.50`, billing every thinking token **exactly once**.
   - **Do NOT add `antigravity` to `reasoningIncludedInOutput`.**

---

## 5. Unit-Rate Delta Summary (USD per 1M Tokens — Synthetic, No Personal Data)

| Model SKU | Previous Local Resolution (in / out / cr / cw) | Updated Official Rate (in / out / cr / cw) | Unit Change |
|---|---|---|---|
| `gemini-4-helium` / `gemini-helium` / `Gemini4Helium` | `unpriced` (`0 / 0 / 0 / 0`) | `1.50 / 7.50 / 0.075 / 0` | Missing → official rate |
| `glm-5.4` | fuzzy `glm-5` (`1.00 / 3.20 / 0.20 / 0`) | `1.40 / 4.40 / 0.26 / 0` | `+0.40 / +1.20 / +0.06 / 0` |
| `glm-5.3-flashx` | fuzzy `glm-5.3-flash` (`0.15 / 0.50 / 0.03 / 0`) | `0.37 / 1.25 / 0.075 / 0` | `+0.22 / +0.75 / +0.045 / 0` |
| `step-5` | `unpriced` (`0 / 0 / 0 / 0`) | `1.00 / 2.70 / 0.10 / 1.00` | Missing → official rate |
| `step-5-preview` | `1.00 / 2.70 / 0.05 / 1.00` | `1.00 / 2.70 / 0.10 / 1.00` | `cache_read`: `+0.05` |
| `mimo-v2.6-pro` | local `unpriced`; Edge `0.348 / 0.696 / 0.00288 / 0` | `0.435 / 0.87 / 0.0036 / 0` | Fixes unpriced + `0.8×` Edge drift |
| `mimo-v2.6-flash` | `0.14 / 0.28 / 0.0028 / 0.14` | `0.14 / 0.28 / 0.0028 / 0` | `cache_write`: `-0.14` (limited-time free) |
| `mimo-v2.6-pro-ultraspeed` | `unpriced` (`0 / 0 / 0 / 0`) | `4.35 / 8.70 / 0.036 / 0` | Missing → official rate |
| `claude-opus-5-5-fast` / `5.5-fast` | `4 / 20 / 0.2 / 5` (dash) or `5 / 25 / 0.5 / 6.25` (dot) | `8.00 / 40.00 / 0.40 / 10.00` | Fixes 2× fast-mode undercount |
| `claude-fable-5-1` / `5.1` | `unpriced` (`0 / 0 / 0 / 0`) | `10.00 / 50.00 / 0.25 / 12.50` | Missing → official rate |
| `claude-opus-5-6` / `5.6` | fuzzy `claude-opus-5` (`5 / 25 / 0.5 / 6.25`) | `4.00 / 20.00 / 0.20 / 5.00` | `-1.00 / -5.00 / -0.30 / -1.25` |
| `claude-opus-5-6-fast` / `5.6-fast` | fuzzy `claude-opus-5` (`5 / 25 / 0.5 / 6.25`) | `8.00 / 40.00 / 0.40 / 10.00` | Fixes fast-mode fallback |
| `claude-sonnet-5-6` / `5.6` | `unpriced` (`0 / 0 / 0 / 0`) | `2.00 / 10.00 / 0.10 / 2.50` | Missing → official rate |

---

## 6. Edge 8-Copy Parity Requirement

All 13 Tier-1 updates are kept byte-identical across:
1. `src/lib/pricing/curated-overrides.json` + `src/lib/pricing/matcher.js`
2. Canonical Edge source: `dashboard/edge-patches/tokentracker-leaderboard-refresh.ts`
3. All **7** Edge mirrors: `tokentracker-account-daily.ts`, `tokentracker-account-summary.ts`, `tokentracker-account-model-breakdown.ts`, `tokentracker-account-heatmap.ts`, `tokentracker-account-monthly.ts`, `tokentracker-account-hourly.ts`, `tokentracker-leaderboard-profile.ts`
4. Generated `supabase/functions/**` rebuilt via `node scripts/supabase/build-functions.cjs` and checked with `npm run check:edge-generated` + `node --test test/edge-pricing-parity.test.js`.
