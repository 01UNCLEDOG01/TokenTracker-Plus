const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname,"../..");
const read = name => fs.readFileSync(path.join(root,name),"utf8");
function functionSql(source,name) {
  const matchName = source.match(new RegExp(`CREATE(?: OR REPLACE)? FUNCTION public\\.${name}\\(`));
  const start = matchName?.index ?? -1;
  if (start < 0) throw Error(`Missing reviewed function ${name}`);
  const match = source.slice(start).match(/AS (\$\w*\$)/);
  if (!match) throw Error(`Missing function delimiter ${name}`);
  const body = source.indexOf(match[1],start)+match[1].length;
  const end = source.indexOf(match[1]+";",body);
  if (end < 0) throw Error(`Missing function end ${name}`);
  return source.slice(start,end+match[1].length+1).replace(/^CREATE FUNCTION/,"CREATE OR REPLACE FUNCTION");
}
const privateFunctions = [
  "tokentracker-device-flow-authorize","tokentracker-device-flow-grant","tokentracker-device-flow-poll",
  "tokentracker-device-token-issue","tokentracker-device-rename","tokentracker-ingest",
  "tokentracker-account-summary","tokentracker-account-daily","tokentracker-account-hourly",
  "tokentracker-account-monthly","tokentracker-account-heatmap","tokentracker-account-model-breakdown",
  "tokentracker-account-devices",
  // Public face: leaderboard + profile + visibility + likes + the pet/embed
  // SVGs and the CLI telemetry heartbeat. The signed refresh pipeline
  // (tokentracker-leaderboard-refresh) stays hosted-only; on a private
  // instance the backend refreshes the snapshot table itself.
  "tokentracker-leaderboard","tokentracker-leaderboard-profile",
  "tokentracker-public-visibility","tokentracker-profile-likes",
  "tokentracker-telemetry","tokentracker-embed-svg","tokentracker-community-models",
  // Achievement union across devices (站主 2026-11-13): devices post their
  // locally-computed unlocks, reads return the merged wall.
  "tokentracker-badge-sync",
];
function steps() {
  const sessions=read("migrations/20260817120000_account-session-states.sql");
  const concurrent=read("migrations/20260719152022_harden-backend-concurrency.sql");
  const hotPaths=read("migrations/20260717013000_harden-backend-hot-paths.sql");
  return [
    {id:"01-private-baseline",sql:read("scripts/self-host/baseline.sql")},
    {id:"02-account-sessions",sql:sessions.slice(0,sessions.indexOf("-- Leaderboard: account-level sources")) + `
CREATE TRIGGER self_host_sessions_insert_cache AFTER INSERT ON public.tokentracker_account_session_states
  REFERENCING NEW TABLE AS changed_new FOR EACH STATEMENT EXECUTE FUNCTION public.self_host_invalidate_usage_cache();
CREATE TRIGGER self_host_sessions_update_cache AFTER UPDATE ON public.tokentracker_account_session_states
  REFERENCING OLD TABLE AS changed_old NEW TABLE AS changed_new FOR EACH STATEMENT EXECUTE FUNCTION public.self_host_invalidate_usage_cache();
CREATE TRIGGER self_host_sessions_delete_cache AFTER DELETE ON public.tokentracker_account_session_states
  REFERENCING OLD TABLE AS changed_old FOR EACH STATEMENT EXECUTE FUNCTION public.self_host_invalidate_usage_cache();` },
    {id:"03-device-identity",sql:functionSql(concurrent,"refresh_tokentracker_device_identity")},
    {id:"04-private-aggregation",sql:[
      read("scripts/self-host/aggregation.sql"),
      functionSql(read("migrations/20260904090000_promote-single-scan-account-usage.sql"),"account_usage_grouped_v2"),
      functionSql(concurrent,"account_usage_grouped_cached"),
      read("migrations/20260918041500_fold-account-summary-and-heatmap-aggregation.sql"),
      read("migrations/20260918043000_fold-account-model-breakdown-aggregation.sql"),
      read("migrations/20260918050000_fold-account-daily-aggregation.sql"),
      read("migrations/20261002090000_compact-account-model-wire.sql"),
      read("migrations/20261003093000_compact-account-summary-model-wire.sql"),
      read("scripts/self-host/private-rpc-access.sql"),
    ].join("\n\n")},
    {id:"04b-deepseek-time-priced-patterns",sql:read("migrations/20261013203000_self-host-deepseek-v41-time-priced-patterns.sql")},
    {id:"04c-self-host-public-face",sql:[
      read("migrations/20261014020000_self-host-public-face.sql"),
      functionSql(hotPaths,"upsert_tokentracker_telemetry_daily"),
    ].join("\n\n")},
    {id:"04d-public-views-revoke",sql:read("migrations/20261014020500_self-host-public-views-revoke.sql")},
    {id:"04e-achievement-badges",sql:read("migrations/20261014030000_achievement-badges.sql")},
    {id:"04f-user-settings-name",sql:read("migrations/20261014040000_self-host-user-settings-name.sql")},
    // Heatmap per-day cost: account_usage_grouped carries SUM(total_cost_usd) and
    // account_heatmap_compact emits [day, tokens, models, cost] — the cloud
    // heatmap tooltip showed 0.00 without it (2026-11-13).
    {id:"04g-heatmap-cost",sql:read("migrations/20261113100000_account-heatmap-cost.sql")},
    // Free Cloud contract only: membership/trial policy and machine admission.
    // This fork sells nothing, so there is no order/payment/gift step to install.
    ...["20261003120000_cloud-subscriptions.sql","20261004120000_cloud-machine-access.sql"]
      .map(name=>({id:name.slice(0,-4),sql:read("migrations/"+name)})),
    {id:"10-self-hosted-policy",sql:read("migrations/20261008120000_self-hosted-access.sql")},
    {id:"11-token-environment-validation",sql:read("migrations/20261008120001_validate-cloud-token-environment.sql")},
    {id:"13-machine-alias-cascade",sql:read("migrations/20261012120000_cloud-machine-alias-cascade.sql")},
    // trae-cn joins the machine-level hourly arm: its local-store feed writes
    // tokentracker_hourly rows (like every other source), while the old third
    // arm read tokentracker_account_session_states — which only ever held the
    // retired cloud-bill sessions (9 models / 17.2亿), so the account views
    // under-counted hourly-backed surfaces by the whole local-feed volume
    // (hero 396.6亿 vs leaderboard 400.2亿; 10-19 daily -2.11亿). Reading
    // hourly unifies trae-cn with every other machine-level source.
    {id:"14-trae-cn-hourly-account",sql:read("migrations/20261020120000_self-host-trae-cn-hourly.sql")},
    // Badge wave 2: nine cloud badges (phoenix .. grand_slam) + catalog
    // hidden flag; rewrites user_badges_refresh/user_badges_full.
    {id:"15-badge-wave-2",sql:read("migrations/20261021120000_self-host-badge-wave-2.sql")},
    // claude_survivor thresholds 50M/500M/5B/50B → 1M/10M/100M/1B.
    {id:"16-claude-survivor-recalibrate",sql:read("migrations/20261021121000_self-host-claude-survivor-recalibrate.sql")},
    // Per-device leaderboard rows: snapshots gain device_id and a
    // (period, window, user, device) unique key. Without it the snapshot writer
    // fails on a fresh installation ("column s.device_id does not exist").
    {id:"17-leaderboard-device-rows",sql:read("migrations/20261112120000_self-host-leaderboard-device-rows.sql")},
    // The leaderboard's provider columns: the upstream per-source set
    // (codex/claude/…) plus this fork's own tools (zcode, dsh, trae-cn,
    // workbuddy, …). Without them every cell rendered "-" on a private
    // instance.
    {id:"18-leaderboard-provider-columns",sql:read("migrations/20261112150000_self-host-leaderboard-provider-columns.sql")},
    // 04g (heatmap cost) re-created account_usage_grouped from a pre-10-20 body and
    // silently dropped trae-cn from the device arm again — account heatmap lost 16
    // days and 7/8 of the trae-cn volume. Re-apply the hourly semantics on top.
    {id:"20-account-trea-cn-restore",sql:read("migrations/20261113230000_account-grouped-trea-cn-restore.sql")},

    // TRAE fold evidence reaches the cloud (owner report 2026-11-15: the account
    // hero billed trae-cn at the list ceiling — $6,003 of $10,292 — because the
    // ingest dropped cache_observed_input_tokens and no evidence table existed).
    // Stores the coverage signal + per-edition fold pools, widens the compact/wire
    // dims with a trailing observed slot, and attaches cursor to its owning device.
    // The fold itself stays read-side in the edge TypeScript.
    {id:"20b-trae-fold-evidence",sql:read("migrations/20261115120000_self-host-trae-fold-evidence.sql")},

    // Achievement union: per-(user, badge) merged unlock map. See
    // tokentracker-badge-sync.ts for the semantics.
    {id:"19-account-badges",sql:read("migrations/20261113060000_self-host-account-badges.sql")},
    // 挣到值 per-tier readings (KI-084): tokentracker-badge-sync stores each
    // tier's earning-device value alongside the unlock timestamps.
    {id:"21-badge-earned-values",sql:read("migrations/20261114120000_self-host-badge-earned-values.sql")},

    // TRAE span guard back into the account aggregation (2026-11-20 regression
    // repair): the dedup round applied the canonical aggregation.sql (frozen
    // pre-10-20 body) straight over the deployed function and reverted both
    // step 14/20 (trae-cn rides the hourly machine arm) and step 20b
    // (cursor_owner) in one stroke — the hero lost 82亿 of real trae-cn hourly
    // volume and every device row re-included the retired SOLO states arm.
    // Re-applies the step-20b body with the read-time trae span guard.
    {id:"22-trae-span-guard",sql:read("migrations/20261120200000_self-host-trae-span-guard.sql")},

    // Ingest-side TRAE cross-batch guard (owner ruling 2026-11-20, option C):
    // the read-side guards keep the views correct, but a client queue replay
    // (append-only ledger + watermark reset) kept re-landing covered `trae`
    // rows — ~37亿 tokens of disk churn. The ingest now refuses a `trae` row
    // whose hour span holds a same-model trae-cn row, against both the stored
    // table and its own batch; landed strays stay read-guarded.
    {id:"23-ingest-trae-cross-batch-guard",sql:read("migrations/20261120210000_self-host-ingest-trae-cross-batch-guard.sql")},

    // Cursor Grok Bot reports a provider charge on usage events, while a later
    // CSV replay can carry the same token snapshot with Cost=0. Preserve the
    // positive amount only for an exact snapshot; changed usage still wins.
    {id:"24-cursor-grok-reported-cost",sql:read("migrations/20261127090000_self-host-cursor-grok-reported-cost.sql")},

    // Agent2API rows for Antigravity duplicate the native Antigravity ledger.
    // Guard both ingest replays and account reads; existing duplicates are
    // removed by a separate backed-up production cleanup, not by this manifest.
    {id:"25-agent2api-antigravity-guard",sql:read("migrations/20261130100000_self-host-agent2api-antigravity-guard.sql")},
    {id:"26-agent2api-antigravity-alias-guard",sql:read("migrations/20261130110000_self-host-agent2api-antigravity-alias-guard.sql")},
    {id:"27-agent2api-antigravity-model-map",sql:read("migrations/20261130120000_self-host-agent2api-antigravity-model-map.sql")},
    {id:"28-agent2api-antigravity-alias-grants",sql:read("migrations/20261130130000_self-host-agent2api-antigravity-alias-grants.sql")},
    // The PC and Mac can upload the same local Agent2API ledger. Collapse only
    // byte-identical usage buckets across devices and attribute the resulting
    // account-level set to the oldest active gateway-owning device.
    {id:"29-agent2api-cross-device-dedup",sql:read("migrations/20261130140000_self-host-agent2api-cross-device-dedup.sql")},
    // Leaderboard snapshots and cloud-computed badge metrics scan hourly rows
    // directly; give them the same Agent2API exact-copy dedup and owner ruling.
    {id:"30-leaderboard-agent2api-dedup",sql:read("migrations/20261130150000_self-host-leaderboard-agent2api-dedup.sql")},
    // Keep the cross-device account aggregate cache warm (owner report
    // 2026-12-01, "云端汇总暂时不可达" on every Windows read): the 30s TTL was
    // shorter than the dashboard's poll interval and every ingest row deleted
    // the whole per-user aggregate cache, so each read was a cold aggregation
    // (1.6-3.4s alone, 5.3-6.1s under the 5-way fan-out) and lost the local
    // proxy's 8s race. The TTL becomes the freshness contract (5min), the
    // upload paths stop destroying the cache, and corrective deletes keep
    // invalidating.
    {id:"31-account-cache-ttl",sql:read("migrations/20261201033000_self-host-account-cache-ttl.sql")},
    // Step 31 also dropped the write-path invalidation triggers. That broke the
    // "an upload is visible in the next account read" invariant the suite
    // encodes (whole-row corrections, the trae-cn evidence fold), and step 31
    // is already installed with a frozen checksum - so the invalidation is
    // restored here. The cost fix stays: the 5 minute cache TTL makes the
    // aggregate reusable between uploads instead of re-scanning on every poll.
    {id:"32-account-cache-write-invalidation",sql:read("migrations/20261201040000_self-host-account-cache-write-invalidation.sql")},
    // account_daily_wire packed source/tier indices but omitted their name
    // dictionaries. TRAE dims decoded as source=undefined, skipping the cache
    // fold on daily/heatmap while summary/model-breakdown were folded.
    {id:"33-account-daily-wire-names",sql:read("migrations/20261201160000_self-host-account-daily-wire-names.sql")},
    // Leaderboard privacy gate (2026-12-05): live leaderboard_public consent,
    // contiguous public ranks, filtered counts, anonymous identity stripping.
    // The reader now calls leaderboard_public_page() and fails closed without it.
    {id:"34-leaderboard-public-privacy",sql:read("migrations/20261205120000_leaderboard-public-privacy-gate.sql")},
    {id:"35-claims-revision",sql:read("migrations/20261205120200_claims-revision.sql")},
    // TRAE CN bill credits (2026-12-13, owner-approved option A): the official
    // usage API stopped reporting session tokens and switched to a credits/¥
    // bill. The parser captures credits_float/cost_money_float (display
    // metrics only — total_cost_usd and the ceiling fold stay untouched); this
    // step stores them on tokentracker_hourly, carries them through
    // account_usage_grouped and the model-breakdown compact/wire (trailing
    // slots 10/11), and fixes the ingest batch tie-break so zero-token
    // re-emissions can land their credits. The request-only footnote is
    // removed dashboard-side in the same batch.
    {id:"36-trae-cn-bill-credits",sql:read("migrations/20261213060000_self-host-trae-cn-bill-credits.sql")},
    // Leaderboard account-first (站主 2026-12-13): the board ranks account rows
    // only; device rows become expandable sub-rows (devices array) priced by
    // the refresh edge's own pricing path instead of the ≈0 hourly cost sum.
    // Retires the 2026-12-12 SQL device cron and rebuilds all device rows.
    {id:"37-leaderboard-account-first",sql:read("migrations/20261213120000_leaderboard-account-first.sql")},
    // trae-cn leaderboard source (站主 2026-12-13): read the full hourly history
    // instead of the session-states subset (21.5亿 vs 121.2亿 tokens); the board
    // was under-reporting TRAE CN by ~99.6亿. Hourly rows are unique per
    // (user, hour, model), so the account-level MAX pick keeps dedup intact.
    {id:"38-leaderboard-trae-cn-hourly-source",sql:read("migrations/20261213160000_leaderboard-trae-cn-hourly-source.sql")},
    // TT-LB-02 W4: one canonical hourly usage contract for account and device
    // rows. TRAE CN follows machine-cluster semantics (not cross-device MAX);
    // Cursor stays account-level; Agent2API reuses the account guards. Existing
    // function signatures stay stable; the old step 38 file is not edited.
    {id:"39-leaderboard-canonical-usage",sql:read("migrations/20261213180000_leaderboard-canonical-usage.sql")},
    // W4-R2: Cursor owner is display-only (account stats read all copies);
    // zero-Token TRAE CN rows cannot suppress old TRAE with positive Tokens.
    // Step 36 stays untouched; these are CREATE OR REPLACE overrides.
    {id:"40-trae-coverage-cursor-decouple",sql:read("migrations/20261213190000_leaderboard-trae-coverage-and-cursor.sql")},
    // W5: canonical-row TRAE pricing components (measured/unmeasured split).
    {id:"41-leaderboard-trae-pricing-components",sql:read("migrations/20261213200000_leaderboard-pricing-components.sql")},
    // W5-R2: restricted per-account TRAE pricing components. Reuses the
    // account pages' own hour-grain canonical rows so the 50% gate and
    // Math.min clamp are applied before any day/month rollup.
    {id:"42-account-pricing-components",sql:read("migrations/20261213210000_account-pricing-components.sql")},
    // W5-R2-R: canonical rows before located/grouped SUM, shared by account
    // aggregation and pricing components. Keeps the original hour_start and
    // therefore the per-row 50% gate, Math.min clamp and pricing tier.
    {id:"43-account-canonical-pricing",sql:read("migrations/20261213220000_account-canonical-pricing.sql")},
    // W6-A0: leaderboard reported/unreported split for authoritative sources.
    {id:"44-leaderboard-reported-costs",sql:read("migrations/20261214120000_leaderboard-reported-costs.sql")},
    // W6-A: historical total reads before through must not see future rollup.
    {id:"45-leaderboard-total-cut",sql:read("migrations/20261214130000_leaderboard-total-cut.sql")},
    // W6-B/C: additive historical pricing components + combined read.
    {id:"46-leaderboard-pricing-history",sql:read("migrations/20261214140000_leaderboard-pricing-history.sql")},
    // W6-R: wire historical pricing components into refresh, fix boundaries,
    // missing-raw completeness, device-less accounts, invalidation and advance.
    {id:"47-leaderboard-pricing-history-integration",sql:read("migrations/20261214150000_leaderboard-pricing-history-integration.sql")},
    // W6-CLOSE: restore cold/hot canonical & owner reads, verify archive
    // integrity without blanket-blocking valid archives, sync rollup/pricing
    // revisions, preserve loss evidence, wire user erasure, and emit reported
    // token breakdown for bidirectional coverage gating.
    {id:"48-leaderboard-cold-hot-close",sql:read("migrations/20261214160000_leaderboard-cold-hot-close.sql")},
    // W7: striped monotonic epoch + read version validation (P0-A), atomic
    // staging/publish RPC (P0-B), self-host canonical + cluster pricing parity
    // (L02), per-user revision/loss isolation, per-key archive proof, and
    // erase/reset concurrency locks.
    {id:"49-leaderboard-w7-reliability",sql:read("migrations/20261214180000_leaderboard-w7-reliability.sql")},
    // W7-CLOSE: atomic 64-slot FOR SHARE publish commit barrier (C01),
    // transition-guarded epoch triggers covering rollup/pricing/auth.users
    // while suppressing zero-row/no-op/telemetry churn (C01/C04), and scoped
    // unowned account pricing parity (C03).
    {id:"50-leaderboard-w7-close",sql:read("migrations/20261214200000_leaderboard-w7-close.sql")},
    // W8-B: track updated_at, archive_revision, and devices.created_at in
    // accounting epoch triggers while keeping zero-row/no-op suppression intact.
    {id:"51-leaderboard-w8-parity-and-triggers",sql:read("migrations/20261215000000_leaderboard-w8-parity-and-triggers.sql")},
    // TT-TRUST-V1 P0-B: carry AStudio dated rows through the existing queue /
    // ingest path, preserve unknown-request / partial-cost flags in a sparse
    // quality table, store undated AStudio history separately (all-time only),
    // and expose canonical quality metadata to the account edges.
    {id:"52-astudio-cloud-sync",sql:read("migrations/20261218120000_astudio-cloud-sync.sql")},
    // TT-OAI-V5 follow-up (KI-087): the hosted account_reported_cost_components
    // was switched outside the migration chain to the step-42 money-only shape
    // plus `openai`, which broke the step-48 token split and the account reads.
    // One reviewed definition: authoritative sources keep the reported /
    // unreported token split, the OpenAI official supplement stays money-only.
    // Signature and return type are unchanged, so it replaces in place.
    {id:"53-account-reported-cost-openai",sql:read("migrations/20261220120000_account-reported-cost-openai.sql")},
    // TT-OAI-V5 R3 W01-B (P0): the account rollup RPCs drop total_cost_usd, so
    // the account leaderboard row priced the OpenAI supplement sentinel at $0
    // ($9,439.58 vs $25,491.67 device sum = missing $16,052.09 on 2026-12-21).
    // Fold `openai` into leaderboard_reported_cost_components beside the
    // authoritative sources so the account path reads the same reported money
    // the device path already carries. Only the p_sources list changes.
    {id:"54-leaderboard-reported-cost-openai",sql:read("migrations/20261221170000_leaderboard-reported-cost-openai.sql")},
    // TT-OAI-V5 P0 (2026-12-21): OpenAI official-supplement space dedupe. The
    // supplement is account/space-level official usage; hourly rows now carry
    // the non-personal space fingerprint + official day/overlap operands and
    // ingest recomputes the supplement once per (space, day) instead of
    // summing one residual per device.
    {id:"55-openai-supplement-space-dedupe",sql:read("migrations/20261222090000_self-host-openai-supplement-space-dedupe.sql")},
    // W03-A/B/C: supersedes the step-55 draft (never applied to production) with
    // independent semantics: device tombstone != official withdrawal != zero;
    // per (space, UTC day) recompute; primary key carries official_space_hash so
    // one device can hold two workspaces on one day; linear authoritative unit
    // rate replaces the old proportional cost cap.
    {id:"56-openai-supplement-ledger-v2",sql:read("migrations/20261222100000_self-host-openai-supplement-ledger-v2.sql")},
    // TT-PLUS v1.63.3 R3: monotonic observed_at dedupe (no MAX-token drop of
    // downward revisions or tombstones), environment-scoped space-day recompute,
    // rate fallback, and 6-column PK compatibility for legacy device merge /
    // archive restore.
    {id:"57-openai-supplement-ledger-v3",sql:read("migrations/20261222110000_self-host-openai-supplement-ledger-v3.sql")},
    // TT-PLUS v1.63.3 W04-B & W04-A: immutable snapshot_id, atomic total-window
    // swap, single-snapshot reads, and underscore-normalized pricing tier.
    {id:"58-leaderboard-snapshot-consistency",sql:read("migrations/20261222120000_leaderboard-snapshot-consistency-and-pricing-tier.sql")},
    {id:"59-leaderboard-trae-fold-null-observed",sql:read("migrations/20261222160000_leaderboard-trae-fold-null-observed.sql")},
    // TT-OAI-HOTFIX-V1 (v1.63.4): proof-carrying retirement & anti-resurrection
    // guard for legacy blank-hash OpenAI official-supplement rows.
    {id:"60-openai-supplement-legacy-upgrade",sql:read("migrations/20261222170000_self-host-openai-supplement-legacy-upgrade.sql")},
    // Preserve Codex Priority token subsets through ingest and every account
    // rollup. Additive trailing wire slots keep legacy readers at Standard.
    {id:"61-codex-priority-cloud-cost",sql:read("migrations/20261228120000_codex-priority-cloud-cost.sql")},
    // Dated list prices (Gemini 3.8 Flash, 2027-01-01): post-boundary usage for
    // day-folded leaderboard windows, from the day-dimensioned rollup plus the
    // canonical tail. Read-only; no schema change.
    {id:"62-leaderboard-dated-pricing-usage",sql:read("migrations/20261231120000_leaderboard-dated-pricing-usage-since.sql")},
    // P0 2027-01-02: the OpenAI official supplement is a daily total with an
    // unknown type split. The space-day keeper row must not store that total as
    // input_tokens (which made account views show "all ordinary input, cache 0").
    {id:"63-openai-supplement-unknown-split",sql:read("migrations/20270102120000_openai-supplement-unknown-split.sql")},
    // The privilege statements live in 20261205120100_*.sql for hosted
    // deployments. They are intentionally NOT a self-host install step: the
    // embedded installer resolves a REVOKE against a function created in the
    // same install run and fails (PGlite/self-host executor limitation). The
    // function itself redacts anonymous identity and filters live consent, so
    // default PUBLIC EXECUTE on a self-host instance still exposes only public
    // rows; hosted applies the grant migration as its own step.
  ];
}
module.exports={root,read,functionSql,privateFunctions,steps};