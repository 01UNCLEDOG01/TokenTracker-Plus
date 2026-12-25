# Sessions SWR & Anti-Rescan Local Baseline Study (2026-12-24)

> **Status**: Read-only baseline study & architecture assessment — **no session code was modified**.  
> Objective: measure real local session analytics overhead before deciding whether/how to adopt upstream `TT #1291` (SWR + per-session Antigravity caching) and `TT #1315` (`content_digest` SHA-256 anti-ctime-rescan + decoupled Codex `session_index.jsonl`).

---

## 1. Key Finding: Fork Already Ships SWR — With a Subtle Stale-Latch Risk

Unlike upstream prior to `TT #1291`, **TokenTracker-Plus already ships Stale-While-Revalidate (SWR)** for `/functions/tokentracker-sessions` via:
- `src/lib/sessions-disk-cache.js` (`sessions-browser-cache.json`, schema v1, `24h` TTL)
- `src/lib/local-api.js` (lines `5960–5980`), returning `{ stale: true, asOf: stale.savedAt, ... }` immediately and rebuilding in the background.

However, reading the actual fork code surfaced **two concrete differences** from `TT #1291`:
1. **Stale-latch trap in L1 `_sessionsCache`**: On a disk-cache SWR hit (`src/lib/local-api.js:5966`), `{ stale: true, ... }` is written directly into the in-memory `_sessionsCache`. If the background rebuild fails or is skipped (e.g., while warmup is in flight), subsequent callers within the L1 TTL receive the stale payload without triggering a retry.
2. **Duplicate disk snapshot**: `sessions-browser-cache.json` (`7.33 MiB`) duplicates nearly the full contents of `session.queue.jsonl` (`6.51 MiB`), adding extra disk I/O and memory pressure on startup/refresh.

---

## 2. Read-Only Local Mac Baseline Measurements

All measurements were strictly read-only against existing local artifacts (zero writes to live `session.queue.jsonl`, zero conversation bodies/titles read, zero personal paths recorded).

### 2.1 Artifact Sizes & Memory Footprint

| Artifact | Size | Rows / Entries | Notes |
|---|---:|---:|---|
| `session.queue.jsonl` | `6,512,861 B` (`6.21 MiB`) | `529` sessions | `SIDECAR_VERSION = 53` |
| `session.queue.jsonl.meta.json` | `67,979 B` (`66.39 KiB`) | `375` `files` entries | Uses hashed keys (no raw paths leaked) |
| `sessions-browser-cache.json` | `7,329,869 B` (`6.99 MiB`) | `schemaVersion: 1` | Duplicate L2 SWR cache (`24h` TTL) |
| `codex` `session_index.jsonl` | `13,250 B` (`12.94 KiB`) | `92` lines | Coupled into every Codex rollout `stat_key` |
| `antigravity` conversation DBs | `1,474,265,088 B` (`1.37 GiB`) | `92` `.db` files | Coupled via batch invalidation |
| Incomplete markers | `0` | — | Clean local state (no locked DB markers) |

Process RSS during cold read+parse of both `session.queue.jsonl` and `sessions-browser-cache.json`: **`38.7 MiB` → `96.3 MiB`** (`+57.6 MiB`; JS heap used after parse: `40.5 MiB`).

### 2.2 Per-Source Session Breakdown

| Source | Sidecar Sessions | Est. JSON Bytes | Share of Sidecar | Total Tokens | Discovered Live Files |
|---|---:|---:|---:|---:|---:|
| `codex` | `214` | `4,351,105 B` | `66.8%` | `7,156,374,942` | `114` rollout files |
| `zcode` | `55` | `1,437,200 B` | `22.1%` | `5,344,491,344` | `1` DB |
| `antigravity` | `81` | `390,384 B` | `6.0%` | `3,586,099,837` | `92` DBs (`1.37 GiB`) |
| `dsh` | `179` | `327,894 B` | `5.0%` | `13,942,757,996` | (sidecar-tracked) |
| **Total** | **`529`** | **`6,512,861 B`** | **`100%`** | **`30,029,724,119`** | — |

### 2.3 Measured Latencies (Read-Only Warm / Discovery Paths)

| Operation | Measured Wall Time | Notes |
|---|---:|---|
| `discoverSessionFiles(home)` | `12.51 ms` | Walks 26 provider roots (114 Codex, 92 Antigravity, 1 ZCode) |
| `session.queue.jsonl` read | `8.48 ms` | `6.21 MiB` |
| `session.queue.jsonl` JSONL parse | `13.07 ms` | `529` rows |
| `session.queue.jsonl.meta.json` parse | `0.68 ms` | `375` entries |
| `sessions-browser-cache.json` read + parse | `17.37 ms` | `6.99 MiB` |
| Sort + `JSON.stringify` (`/api/sessions` payload) | `20.72 ms` | `6,512,875 B` serialized |

*Note: Full end-to-end cold `buildSessionAnalytics({ home })` was intentionally **not** run against the real home directory because `resolveSessionSidecarPath(home)` writes directly to the live `session.queue.jsonl` / `meta.json` / archive. Warm discovery + parse total is `< 60 ms` on this machine, so the dominant cost when invalidation triggers is re-parsing `1.37 GiB` of Antigravity `.db` files and `114` Codex rollout transcripts.*

---

## 3. Comparison vs Upstream `TT #1291` & `TT #1315`

| Capability | Upstream PR | Fork Current State | Real Local Impact | Risk Assessment |
|---|---|---|---|---|
| SWR immediate snapshot on `/tokentracker-sessions` | `TT #1291` | **Already implemented** (`sessions-disk-cache.js`), **but** writes `{ stale: true }` into L1 `_sessionsCache` | Medium (eliminates stale-latch risk & avoids redundant `7.33 MiB` copy if unified onto sidecar) | **Low** if fixing only the L1 stale-latch |
| `await_inflight=1` single-flight follow-up | `TT #1291` | Absent | Low–Medium (smoother UI hot-swap after background refresh) | **Low** |
| Antigravity per-session cache key (avoid batch rescan) | `TT #1291` | Absent | **High** — `92` DBs totaling **`1.37 GiB`** on this machine | **Medium** — must preserve `.antigravity-incomplete` fallback and SQLite WAL/SHM consistency |
| Anti-`ctime`-only rescan (`content_digest` SHA-256) | `TT #1315` | Absent (`stat_key` includes `ctimeMs`) | **Medium–High** on machines with backup/sync/xattr tools touching `ctime` (and macOS vs Windows `ctime` semantics differ) | **Medium** — hashing large transcripts adds cold-miss CPU; requires schema compatibility with `SIDECAR_VERSION = 53` |
| Decouple Codex `session_index.jsonl` from rollout parse `stat_key` | `TT #1315` | Absent (renaming 1 thread invalidates all `114` Codex rollouts) | **High** — Codex represents **`66.8%`** of sidecar bytes (`4.35 MiB`, `214` rows) | **Low–Medium** — title overlay only; must verify deleted/renamed threads still update |

---

## 4. Correctness, Compatibility & Privacy Risks

1. **`SIDECAR_VERSION` (`53`) compatibility**: Adding `content_digest` or changing per-session `_cache_key` shape triggers a full one-time rebuild if `SIDECAR_VERSION` is bumped. Avoid bumping unless strictly required; support missing `content_digest` gracefully on legacy rows.
2. **Stale-latch trap**: Never cache temporary `{ stale: true }` responses in L1 `_sessionsCache` for the full TTL window.
3. **Antigravity completeness contract**: Any per-session Antigravity cache split MUST preserve whole-source `.antigravity-incomplete` fallback when a previously observed `.db` temporarily disappears or fails to open, and include `-wal`/`-shm` sidecars in stat keys.
4. **Cross-platform `ctime` semantics**: On Windows (`birthtime`/`ctime`) vs macOS (`ctime` metadata-change time), `ctime` moves for different reasons; SHA-256 `content_digest` avoids blind trust but must be capped/streamed so huge JSONL files do not spike memory.
5. **Privacy invariants**: Neither `content_digest` nor cache keys may persist raw user file paths or prompt/conversation text; hashed keys (already used in `meta.json`) must be preserved.

---

## 5. Recommendation (Staged Go / No-Go)

- **Do NOT blindly rewrite `session-analytics.js` in one monolithic PR.** Warm read/discovery on this Mac is already fast (`~12.5 ms` discovery, `~21.6 ms` sidecar read+parse).
- **Recommended staged sequence (separate future PRs)**:
  1. **Go (Small, Low Risk) — Fix L1 stale-latch in `src/lib/local-api.js`**: Stop writing `{ stale: true }` payloads into `_sessionsCache` (`5966`), and measure whether `sessions-browser-cache.json` can be retired in favor of reading `session.queue.jsonl` directly (reclaiming `~7 MiB` disk + duplicate JSON parse).
  2. **Go (High ROI, Medium Risk) — Decouple Codex `session_index.jsonl` title overlay from rollout re-parsing**: Avoids re-parsing all `114` Codex rollouts (`66.8%` of sidecar bytes) on a single thread rename.
  3. **Go (High ROI, Medium Risk) — Antigravity per-session cache keys**: Prevents active-session writes from invalidating `1.37 GiB` (`92` DBs) of unchanged history, with explicit tests for `.antigravity-incomplete` and WAL/SHM.
  4. **Defer — SHA-256 `content_digest` (`TT #1315`)**: Implement only after collecting real `ctime`-churn counts across Windows and macOS user setups; add an opt-in `sidecarDir` parameter first so isolated end-to-end cold-build benchmarks can run safely without touching the live user sidecar.
