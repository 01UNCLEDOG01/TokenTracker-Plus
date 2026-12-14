# TokenTracker-Plus agent instructions

This fork is local-first and ships its own Windows package, native macOS package, and source. Follow these rules for work in this repository. Read only the linked section needed for the task. When an instruction points to a local-only ledger that is absent, proceed from tracked sources and current Git/CI evidence, and report the missing ledger if it blocks a decision.

## Source of truth and task-specific reading

| Task | Read before changing or making a decision |
|---|---|
| Project architecture, token accounting, data formats, release implementation details | [CLAUDE.md](./CLAUDE.md), relevant section |
| Product behavior, user-facing wording, layout | [PRODUCT.md](./PRODUCT.md) |
| Privacy, authentication, local API, desktop boundaries | [SECURITY.md](./SECURITY.md) and relevant code/tests |
| Database schema, self-host install/upgrade, migration or hosted release | [docs/self-hosting-backend.md](./docs/self-hosting-backend.md), [docs/self-hosting-remaining-acceptance.md](./docs/self-hosting-remaining-acceptance.md), [docs/PRE-RELEASE-CHECKLIST.md](./docs/PRE-RELEASE-CHECKLIST.md), plus the migration itself |
| Provider parsing, token totals, pricing or subscription-limit reporting | CLAUDE.md “Token normalization” and “Parser correctness”; relevant provider docs, parser, pricing code, tests, and authoritative provider billing evidence |
| Perks cards, sorting, claim cycles or benefits copy | CLAUDE.md “Project-wide” as relevant; `docs/getting-started.zh-CN.md`, `dashboard/src/content/copy.csv`, implementation and validators |
| Native Windows/macOS UI or packaging | CLAUDE.md “Native ↔ web bridge” and “Release workflow”; platform scripts, package verifier, tests, and current CI workflow |
| Gate selection or release | `package.json` scripts, `.github/workflows/ci.yml`, `.github/workflows/release-windows.yml`, `scripts/version-files.cjs`, platform package verifiers, and `docs/PRE-RELEASE-CHECKLIST.md` as applicable |
| Current unfinished work, prior handoff, local release ledger | Read `HANDOFF.md`, `KNOWN_ISSUES.md`, `FORK_STATUS.md`, `GATE_REGISTRY.md`, or `RELEASE_LEDGER.md` in the authorized local checkout, including the primary checkout for linked worktrees. These may be local-only and are not required to exist in a public clone. Never invent their contents. |

Tracked architecture and release mechanics live in CLAUDE.md. This file governs fork-specific workflow and approval. In a conflict, this file governs branch, privacy, fork workflow, and approval; verify technical behavior against current source and tests. `README.md` is user-facing. `CHANGELOG.md` is the public summary, not a private handoff ledger.

## Current cloud backend (read before any deployment or migration)

- Always resolve the live cloud backend from the desktop client's persisted runtime configuration and `.env.local` before any schema change, edge-function deploy, or production diagnostic. Never infer the deployment target from historical runbooks, archived self-host notes, or old example base URLs — those describe retired targets.
- Hosted schema and function changes go through the Supabase Management API and `supabase functions deploy --use-api --no-verify-jwt`; tokens stay in `.env.local` and are never printed.
- Current deployment state, including retired-instance notes, is recorded in the local-only handoff ledger, which every handoff reads first. Keep specific host identities and deployment history out of tracked files.

For handoff, start with the current local HANDOFF. Before commits/deployments consult the local GATE_REGISTRY when available; run `npm run validate:fast` before committing. Reconcile dated notes against Git, scripts and actual installed versions. Keep the five private ledgers out of Git. Update FORK_STATUS and applicable KNOWN_ISSUES after a batch, keep HANDOFF to the latest round and index resolved issues in one line. Archive completed dated sections outside the repo with a byte-preserving backup first. Record release history only in RELEASE_LEDGER and synchronize version references in FORK_STATUS, HANDOFF and GATE_REGISTRY. Trae CN and ZCode use their own local error ledgers: consult applicable lessons first, append dated entries with provenance, never overwrite the other tool's history.

## Product, accounting, privacy, and commercial integrity

- The product reports AI tool usage locally. Count tokens and timestamps only. Never collect, persist, log, upload, or disclose prompts, responses, conversation bodies, or user code contents.
- Keep accounts, devices, snapshots, exports, and cloud rows scoped to the authenticated owner. Enforce authorization server-side with RLS or endpoint checks; client storage or UI state is not authorization. Local HTTP services remain loopback-only with their host/authentication protections.
- Do not expose provider credentials outside the user's machine. Never hardcode, commit, print, or log secrets. Use `.env.local` and `.insforge/project.json` only for an explicitly authorized task that needs them. For authorized operations check existing local GitHub and Supabase credentials before asking, avoid repeated logins, and flag any exposure for rotation. Never create `.dev.vars`.
- Token and cost totals must follow CLAUDE.md “Token normalization”. Cost uses the billable token columns, never `total_tokens`. Treat cache, reasoning, cumulative versus snapshot fields, deduplication, retries, and mirrored databases as provider-specific semantics. Verify new or changed accounting against raw source usage and an authoritative provider billing source before release. Do not describe estimates, entitlements, discounts, or visible savings as amounts billed or received.
- Never change pricing, paid/free semantics, subscription entitlements, credits, referral/discount value, or billing reconciliation while absorbing upstream changes without explicit owner approval. Reconcile before/after local totals. The upstream zero-price/free rule remains rejected. Preserve read-only boundaries for provider billing integrations and distinguish authoritative API values from estimates or scrape fallbacks.
- Public leaderboard/profile data requires explicit current consent and server-side filtering, minimal fields, and account isolation. Before heuristic bulk moderation or deletion, run the documented blast-radius guard and review the exact affected account set. Treat scores as candidates, not verdicts.
- Changes to user-visible product behavior should improve accuracy, clarity, and real user usefulness. Verify rendered DOM/text for UI claims. Avoid invented totals, confusing estimates, unnecessary UI, and copy that implies a subscription or payout that the data cannot establish.

## Data compatibility and migrations

- Persisted client state, local databases, cursors, caches, snapshots, and cloud rows need an explicit compatible migration or version invalidation when their shape or meaning changes. Do not tell users to clear data or reinstall as a repair strategy. Add mappings at read time when appropriate, and preserve recoverable source data.
- Queue rewrites must use reader semantics (`createAsyncQueueReader`, last-wins/resolve), not sum raw JSONL rows. Back up first, dry-run, and refuse writes if invariants fail. Data-migration changes require consecutive sync runs and an upgrade test against existing data.
- Never apply all historical SQL migrations to an existing self-hosted database. Follow the current installer manifest and migration ledger. An unchanged reinstall does not prove upgrade compatibility. Back up, test the intended upgrade on an isolated database, check permissions/RLS and rollback or recovery, and obtain owner approval before changing any hosted/production database or deploying migrations/functions.
- For migrations, privacy gates, billing, account isolation, or data repair, use `docs/PRE-RELEASE-CHECKLIST.md` and the relevant self-host acceptance notes. Keep unverified hosted, real multi-device, and production steps explicitly blocked rather than inferring success from local tests.
- Current usage-cursor truth is `src/lib/cursor-store.js` via `readCursorStateSummary()`. `cursors.json` can be a frozen compatibility copy. Audits and backups must include the active `cursor-store-v2` generation.

## Platforms, build, and release

- Current development and integration branch is `main`; push only to this fork's `origin`, never the upstream author's repository. Check `git status` and fetch before reconciling. Do not force-push shared branches or overwrite another worktree's changes. Use path-specific staging. Reconcile untracked collisions first. Batch one push per round; never push behind main, while its CI is queued, or during another release. Verify remote HEAD and divergence after push.
- Windows and native macOS are shipping clients. Linux CI is a test runner, not a client. Do not add platform-parity gates where implementations are independent, add macOS/Linux client jobs, or widen CI triggers. Keep the public-repository guard on Windows hosted build minutes.
- Markdown-only main pushes skip ci.yml; PRs and other workflows have their own triggers. For code changes, use the affected CI jobs and tests. Reuse evidence only when commit/payload, inputs, dependencies, and environment are equivalent. For high-risk changes, release, shared runtime, migrations, security, or insufficient targeted coverage, run the required broader checks. Do not repeat an equivalent check solely for another report. A test failure must be reproduced in a clean, isolated scope before attributing it to the baseline.
- Windows embedded runtime and dashboard are build products. Use the governed bundle/package chain and verifier; do not hand-copy `EmbeddedServer`. Native macOS uses committed Xcode project and `bundle-node.sh` → `package-macos.sh` → `verify-macos-package.cjs`, followed by a Mac install smoke. Do not claim a macOS package verified without a Mac check.
- `npm run mirror:installed` refreshes Windows runtime trees and runs its smoke checks. An authorized mirror must continue through the full same-batch release; never stop at mirroring. Rebundle macOS separately. Persistent state changes need migration/versioning so the installed behavior is immediately testable after restart.
- The root `package.json` is the version source. `scripts/version-files.cjs` defines managed version files. Run the governed version sync/validator for a release; do not hand-edit generated version copies. Source, dashboard, or Windows client changes require the corresponding package/update and version flow. Docs, scripts, CI, and edge-patch-only changes follow the script's current change-scope rules.
- Build locally by default. The manual Windows workflow uploads to drafts only. Follow the current platform release chain and verifier, then test install/runtime behavior. Record artifact size and SHA-256 in the local release ledger if it exists. Release notes are one concise English line.
- Package or release only on owner request, with no fixed cadence. The request includes release commit and push. Create a draft GitHub Release by default. Publish only when the owner explicitly requests Publish. One releaser controls annotated vX.Y.Z tags on pushed main commits with verifiable CI. Before Publish check tests, one adversarial review, runtime/source sync, unique draft and tag binding (rebind after retag), CI, attachment downloads and SHA-256. Sync six-language README counts and screenshots via test/readme-sync.test.js and update About from the same counts. Set Latest by version and verify both platforms’ assets on the same release. Never claim installation, hosted deployment, migration, or Publish from a successful build alone.
- Bump SemVer by user-visible compatibility: breaking behavior/data format is MAJOR, a user-facing feature is MINOR, fix-only packages are PATCH; docs alone require no bump. Breaking release decisions require owner approval. Reconcile upstream billing semantics before absorbing changes.

## Product-specific behavior that needs owner approval

- Perks sorting uses canonical Chinese/English brand sort names and the same order in both locales. Claim status follows cycle: daily resets by Beijing calendar day, monthly on day 1, one-time does not reset. Mixed-cycle cards keep independent controls and persisted cycle dates. Preserve v1 through v2 migration. Use perks-claims.mjs: category views check their cycle, All requires every cycle. Add full pinyin and English uppercase sortNames, sort by earlier brand (exclude generic AI/MaaS) via perks-sort.mjs and run validate:perks.
- Any redesign, consolidation/splitting, claim-cycle change, or claim-key reassignment for perks cards requires explicit owner approval. Do not infer approval from a prior example or implementation convenience.
- Before reporting upstream changes as candidates, compare each item with existing local capability and assess whether other open-source users may need it. Check FORK_STATUS, src/lib/*-limits.js and src/lib/rollout.js; report existing / partial (gap) / absent per item. Do not filter solely by the owner's personal use.
- New UI follows existing components and layout. For quota rows, use the established label/track/percentage structure, `barColor()` palette and `HoverTooltip`; --tt-limits-label-w, h-1.5, emerald/amber/red, cursor-pointer, no native `title`. Hide zero-limit windows and avoid repeating hover details in the body. Read CLAUDE.md “Dashboard layout” for layout and focus-ring constraints.

## Work and evidence

- Require independent review for accounting, permissions, privacy, security and migrations. Keep changes minimal and owned. One writer per file. Do not clean up unrelated or prior-session files. Before editing shared files, inspect their diff and history.
- Prefer effective output and user value over counts of tests, documents, or agent agreement. Avoid repeated scans, reviews, tests, receipts, and status messages when current evidence covers the same change. Do not skip needed checks, independent review, approval, or reproducible evidence to save effort.
- Ordinary work uses targeted tests and a concise receipt. A reviewer or independent acceptance checks source and reruns relevant required tests, but may reuse same-commit evidence for checks that are truly equivalent. Report actual command, result, scope, and uncovered cases. Do not report a pipeline's final status as the tested process exit code.
- For handed-off commits, fetch and validate the delivered base separately before mixing in local changes. Test shared helpers through each affected caller. For performance claims, measure each relevant stage before naming the bottleneck.
- Before changing generated/project docs, inspect their current source and references. Public repo must not receive internal handoff/ledger contents, credentials, personal paths, user databases, or local state.
- Use English conventional commit subjects (`feat:`, `fix:`, `refactor:`, `chore:`, `docs:`, `test:`, `ci:`). Explain each technical term or identifier in plain parentheses on first use in owner reports. Give owner decisions in plain language with the situation, options and tradeoffs, and a recommendation.

## Architecture notes

For code-level contracts and established regression lessons, read the matching CLAUDE.md section when touching that area: provider parsing/accounting, dashboard layout, native bridge, skills registry concurrency, cloud moderation, or known validator false positives. Avoid copying those implementation notes into this file; keep one detailed source.

InsForge/cloud features are optional self-hosted features. The upstream instance is retired and blocked. Use array inserts, auth.users(id) and auth.uid() policies. Before cloud implementation, use the supported InsForge skills and read the self-host docs. Keep credentials external, use authenticated owner-scoped rows and RLS, and preserve both storage `url` and `key`.

## Mandatory closeout (CLEAN-GOV v1)

Every agent on every platform owns its worktrees, branches, temporary files, duplicate dependencies and builds. Record applicable development, review, release, production verification, announcements and archived evidence. Once delivery is formally accepted, review local cleanup. Report full completion only after cleanup and its receipt.

Protect primary and shared checkouts, active work, pending reviews or releases, paused work, holds and unknown owners. A merge, clean status or age alone proves nothing. Freeze exact paths and revisions. Verify remote reachability, original evidence, rollback and recovery, ownership, locks, other sessions and untracked or ignored files. Obtain approval before transferring another task's files. Verify hashes and record custody. Only propose fully recoverable items with no unarchived unique work.

Obtain owner approval for each exact batch. Recheck before acting and skip any drift. Limit cleanup to approved local registrations, unused local branches and artifacts. Use the system trash, verify recovery and never permanently delete or empty trash. No unauthorized remote branch or tag deletion. Report item counts, worktrees before and after, bytes in trash, actual space freed and retained items with reasons. Apply stricter project rules and escalate conflicts.
