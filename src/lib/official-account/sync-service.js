'use strict';

const fs = require('fs');
const path = require('path');
const { OfficialAccountAdapter } = require('./adapter');
const { OfficialAccountLedger, DEFAULT_STALE_THRESHOLD_MS } = require('./ledger');
const { discoverCodexBinary } = require('./binary-discovery');
const { ERROR_CATEGORIES, OfficialAccountError, categoryOf, sanitizeErrorDetailCode } = require('./errors');
const { PROTOCOL_VERSION } = require('./whitelist');
const { writeJsonAtomicSync } = require('../atomic-json');
const { computeFusionPreview, buildOfficialFusionInput } = require('./fusion-input');
const { FUSION_ALGORITHM_VERSION, computeFusionSet } = require('./fusion');
const { computeOfficialSupplement } = require('./supplement');
const {
  BINDING_STATUS,
  buildBinding,
  evaluateBinding,
  bindingSummary
} = require('./binding');
const { buildFusionDataContract } = require('./data-contract');
const { trustedNowDate } = require('./non-overlap-evidence');

const DASHBOARD_SCHEMA_VERSION = 'official-account-dashboard/v1';
const DEFAULT_AUTO_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_AUTO_START_DELAY_MS = 15 * 1000;
const DEFAULT_DISCOVERY_CACHE_MS = 5 * 60 * 1000;
const MAX_AUTO_BACKOFF_MS = 4 * 60 * 60 * 1000;
const VALID_BINARY_PREFERENCES = new Set(['auto', 'npm', 'desktop', 'path', 'override']);

function toIsoOrNull(ms) {
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function normalizePlanLabel(planType) {
  if (!planType || typeof planType !== 'string') return null;
  const map = {
    plus: 'Plus',
    pro: 'Pro',
    prolite: 'Pro Lite',
    promax: 'Pro Max',
    business: 'Business',
    team: 'Team',
    enterprise: 'Enterprise',
    free: 'Free',
    go: 'Go',
    edu: 'Edu'
  };
  return map[planType.toLowerCase()] || planType;
}

function normalizeSummaryPresence(presence) {
  const fields = ['lifetimeTokens', 'peakDailyTokens', 'longestRunningTurnSec', 'currentStreakDays', 'longestStreakDays'];
  const out = {};
  for (const field of fields) {
    const state = presence ? presence[field] : 'missing';
    out[field] = state === 'value' ? 'observed' : state === 'null' ? 'null' : 'missing';
  }
  return out;
}

function isPositiveIntegerString(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return false;
  try {
    return BigInt(value) > 0n;
  } catch (_) {
    return false;
  }
}

function redactSyncResult(result) {
  if (!result || typeof result !== 'object') {
    return { ok: false, error: { category: ERROR_CATEGORIES.UNKNOWN } };
  }
  const out = {
    ok: Boolean(result.ok),
    status: result.status || null,
    discarded: Boolean(result.discarded),
    switch_detected: Boolean(result.switchDetected),
    revision_kind: result.revisionKind || null,
    captured_at: result.capturedAt || null,
    received_at: result.receivedAt || null,
    head_changed: Boolean(result.headChanged),
    error: result.error && typeof result.error === 'object'
      ? {
          category: typeof result.error.category === 'string' ? result.error.category : ERROR_CATEGORIES.UNKNOWN,
          ...(result.error.details && typeof result.error.details === 'object'
            ? {
                details: {
                  ...(Number.isInteger(result.error.details.rpcCode) ? { rpcCode: result.error.details.rpcCode } : {}),
                  ...(sanitizeErrorDetailCode(result.error.details.code)
                    ? { code: sanitizeErrorDetailCode(result.error.details.code) }
                    : {}),
                  ...(Number.isInteger(result.error.details.exitCode) ? { exitCode: result.error.details.exitCode } : {}),
                  ...(typeof result.error.details.exitSignal === 'string' ? { exitSignal: result.error.details.exitSignal.slice(0, 32) } : {})
                }
              }
            : {})
        }
      : null,
    metadata: result.metadata && typeof result.metadata === 'object'
      ? {
          attempts: Number.isInteger(result.metadata.attempts) ? result.metadata.attempts : null,
          client_kind: result.metadata.clientKind || null,
          client_version: result.metadata.clientVersion || null,
          duration_ms: Number.isFinite(result.metadata.durationMs) ? result.metadata.durationMs : null,
          child_pid: Number.isInteger(result.metadata.childPid) ? result.metadata.childPid : null,
          stderr_bytes: Number.isInteger(result.metadata.stderrBytes) ? result.metadata.stderrBytes : null,
          account_context_confirmed: Boolean(result.metadata.accountContextConfirmed),
          account_updated_notifications: Number.isInteger(result.metadata.accountUpdatedNotifications)
            ? result.metadata.accountUpdatedNotifications
            : 0
        }
      : null
  };
  return out;
}

/**
 * Formal local sync orchestration for the official OpenAI account activity
 * feature. It is deliberately independent from the existing Codex tool ledger:
 * only this service's dedicated dataDir is read/written, and it never touches
 * the existing Codex tool data store, its card, rankings, achievements, cost
 * summaries or device distribution.
 */
class OfficialAccountSyncService {
  constructor(options = {}) {
    const dataDir = options.dataDir
      || (options.ledger && options.ledger.dataDir)
      || null;
    if (!dataDir && !options.adapter) {
      throw new OfficialAccountError(ERROR_CATEGORIES.LEDGER_IO_ERROR, 'dataDir is required');
    }
    this.dataDir = dataDir ? path.resolve(dataDir) : path.resolve(options.adapter.ledger.dataDir);
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    this.now = options.now || (() => new Date());
    this.timers = options.timers || { setTimeout, clearTimeout };
    this.autoSyncIntervalMs = Number.isFinite(options.autoSyncIntervalMs)
      ? options.autoSyncIntervalMs
      : DEFAULT_AUTO_SYNC_INTERVAL_MS;
    this.maxAutoBackoffMs = Math.max(MAX_AUTO_BACKOFF_MS, this.autoSyncIntervalMs);
    this.autoStartDelayMs = Number.isFinite(options.autoStartDelayMs)
      ? options.autoStartDelayMs
      : DEFAULT_AUTO_START_DELAY_MS;
    this.discoveryCacheMs = Number.isFinite(options.discoveryCacheMs)
      ? options.discoveryCacheMs
      : DEFAULT_DISCOVERY_CACHE_MS;
    this.staleThresholdMs = Number.isFinite(options.staleThresholdMs)
      ? options.staleThresholdMs
      : DEFAULT_STALE_THRESHOLD_MS;
    this.preferencesFile = path.join(this.dataDir, 'preferences.json');
    this.atomicWriteJson = options.atomicWriteJson || writeJsonAtomicSync;
    this.logger = options.logger || null;

    this.discoverBinaryImpl = options.discoverBinaryImpl || ((opts) => discoverCodexBinary({
      ...(options.binaryOptions || {}),
      ...opts
    }));

    if (options.adapter) {
      this.adapter = options.adapter;
      this.ledger = options.ledger || options.adapter.ledger;
    } else {
      this.ledger = options.ledger || new OfficialAccountLedger({
        dataDir: this.dataDir,
        now: this.now,
        atomicWriteJson: options.atomicWriteJson,
        // Formal product default: collection stays off until the user
        // explicitly authorizes it from the dashboard.
        defaultEnabled: false,
        lockStaleMs: options.lockStaleMs,
        lockWaitMs: options.lockWaitMs
      });
      const preference = this._loadPreferences();
      this.adapter = new OfficialAccountAdapter({
        ledger: this.ledger,
        now: this.now,
        binaryOptions: { ...(options.binaryOptions || {}), preference: preference.binary_preference },
        discoverBinaryImpl: (opts) => this._discoverForAdapter(opts),
        clientFactory: options.clientFactory,
        spawnImpl: options.spawnImpl,
        env: options.env,
        cwd: options.cwd,
        requestTimeoutMs: options.requestTimeoutMs,
        usageTimeoutMs: options.usageTimeoutMs,
        totalTimeoutMs: options.totalTimeoutMs,
        maxResponseBytes: options.maxResponseBytes,
        shutdownGraceMs: options.shutdownGraceMs,
        killGraceMs: options.killGraceMs,
        monotonicNow: options.monotonicNow,
        retryOptions: options.retryOptions,
        staleThresholdMs: this.staleThresholdMs,
        sleep: options.sleep,
        atomicWriteJson: options.atomicWriteJson
      });
    }
    this._started = false;
    this._timer = null;
    this._nextAutoSyncAtMs = null;
    this._current = null;
    this._abortController = null;
    this._lastReason = null;
    this._lastSyncResult = null;
    this._consecutiveFailures = 0;
    this._discoveryCache = null;
    // V2 fusion preview: callers may inject a read-only provider for local
    // hourly rows (the server entry wires the authorized local ledger path).
    // Without a provider the preview reports no local rows; this module never
    // discovers or opens local ledger files on its own.
    this.localFusionRowsProvider = typeof options.localFusionRowsProvider === 'function'
      ? options.localFusionRowsProvider
      : null;
    this._fusionCache = null;
    // TT-OAI-V4 W02: derived supplement view (official-only usage). Cached
    // briefly so a page load does not re-derive it per endpoint; the value is
    // a pure function of (official snapshot, local ledger), so a cache hit and
    // a recomputation are indistinguishable — repeated syncs can never inflate
    // the home total.
    this._supplementView = null;
    this.supplementTtlMs = Number.isFinite(options.supplementTtlMs) && options.supplementTtlMs >= 0
      ? options.supplementTtlMs
      : 60 * 1000;
  }

  _loadPreferences() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.preferencesFile, 'utf8'));
      const pref = parsed && typeof parsed.binary_preference === 'string' && VALID_BINARY_PREFERENCES.has(parsed.binary_preference)
        ? parsed.binary_preference
        : 'auto';
      return { binary_preference: pref };
    } catch (_) {
      return { binary_preference: 'auto' };
    }
  }

  _savePreferences(prefs) {
    try {
      this.atomicWriteJson(this.preferencesFile, {
        schema_version: 'official-account-preferences/v1',
        binary_preference: prefs.binary_preference,
        updated_at: this.now().toISOString()
      });
    } catch (_) {
      // Preference persistence failure must not crash the local API; the
      // in-memory preference still applies to this process.
    }
  }

  isEnabled() {
    return this.ledger.isEnabled();
  }

  _discoverForAdapter(opts = {}) {
    if (opts && opts.overridePath) {
      return this.discoverBinaryImpl({ ...opts, preference: 'override' });
    }
    return this._getDiscovery({ force: false });
  }

  _getDiscovery({ force = false } = {}) {
    const nowMs = Date.now();
    if (!force && this._discoveryCache && nowMs - this._discoveryCache.atMs < this.discoveryCacheMs) {
      return this._discoveryCache.result;
    }
    let result;
    try {
      const preference = this._loadPreferences().binary_preference;
      const discovered = this.discoverBinaryImpl({ preference });
      const selected = discovered && discovered.selected ? discovered.selected : null;
      result = discovered && typeof discovered === 'object'
        ? discovered
        : { platform: process.platform, preference, selected: null, candidates: [], found: false };
      if (!result.preference) result = { ...result, preference };
    } catch (err) {
      result = {
        platform: process.platform,
        preference: this._loadPreferences().binary_preference,
        selected: null,
        candidates: [],
        found: false,
        discoveryErrorCategory: categoryOf(err)
      };
    }
    this._discoveryCache = { atMs: nowMs, result };
    return result;
  }

  _capabilityView() {
    const state = this.ledger.loadState();
    const discovery = this._getDiscovery({ force: false });
    const selected = discovery && discovery.selected ? discovery.selected : null;
    const lastError = state.last_error_category;
    let stateName = 'available';
    if (!selected) stateName = 'not_found';
    else if (lastError === ERROR_CATEGORIES.CODEX_NOT_FOUND) stateName = 'not_found';
    else if (lastError === ERROR_CATEGORIES.METHOD_NOT_FOUND) stateName = 'unsupported_client';
    else if (lastError === ERROR_CATEGORIES.INITIALIZE_FAILED) stateName = 'initialize_failed';
    return {
      state: stateName,
      discovered: Boolean(selected),
      client_kind: selected ? selected.kind || null : null,
      client_version: selected ? selected.version || null : null,
      discovery_source: selected ? selected.source || null : null,
      checked_at: toIsoOrNull(this._discoveryCache ? this._discoveryCache.atMs : null),
      last_error_category: lastError || null
    };
  }

  probeEnvironment({ force = false } = {}) {
    this._getDiscovery({ force });
    return this._capabilityView();
  }

  enable({ scheduleDelayMs } = {}) {
    const res = this.adapter.enable();
    this._consecutiveFailures = 0;
    if (this._started) {
      const delay = Number.isFinite(scheduleDelayMs) ? scheduleDelayMs : this.autoStartDelayMs;
      this._scheduleAutoSync(delay);
    }
    return { enabled: true, ...res };
  }

  disable() {
    this._clearTimer();
    const res = this.adapter.disable();
    // Disable increments the adapter generation before cancelling; an active
    // read is therefore discarded as stale rather than marked as a sync error.
    this._abortActiveSync();
    return { enabled: false, ...res };
  }

  setBinaryPreference(preference) {
    if (!VALID_BINARY_PREFERENCES.has(preference)) {
      throw new OfficialAccountError(ERROR_CATEGORIES.SCHEMA_MISMATCH, 'Invalid binary preference');
    }
    const prefs = this._loadPreferences();
    prefs.binary_preference = preference;
    this._savePreferences(prefs);
    this._discoveryCache = null;
    if (this.adapter && this.adapter.binaryOptions) {
      this.adapter.binaryOptions.preference = preference;
    }
    return { binary_preference: preference };
  }

  _abortActiveSync() {
    if (this._abortController) {
      try { this._abortController.abort(); } catch (_) {}
    }
  }

  _clearTimer() {
    if (this._timer) {
      try { this.timers.clearTimeout(this._timer); } catch (_) {}
      this._timer = null;
    }
    this._nextAutoSyncAtMs = null;
  }

  _scheduleAutoSync(delayMs) {
    this._clearTimer();
    if (!this._started || !this.ledger.isEnabled()) return;
    const delay = Math.max(0, Number.isFinite(delayMs) ? delayMs : this.autoSyncIntervalMs);
    this._nextAutoSyncAtMs = Date.now() + delay;
    const timer = this.timers.setTimeout(() => {
      this._timer = null;
      this._nextAutoSyncAtMs = null;
      if (!this._started || !this.ledger.isEnabled() || this._current) return;
      Promise.resolve(this.syncNow({ reason: 'auto' })).catch(() => {});
    }, delay);
    if (timer && typeof timer.unref === 'function') timer.unref();
    this._timer = timer;
  }

  _nextAutoDelayMs(ok) {
    if (ok) return this.autoSyncIntervalMs;
    const failures = Math.max(1, this._consecutiveFailures);
    const exp = Math.min(4, failures);
    return Math.min(this.maxAutoBackoffMs, this.autoSyncIntervalMs * Math.pow(2, exp));
  }

  start() {
    if (this._started) return;
    this._started = true;
    const state = this.ledger.loadState();
    if (!state.enabled) return;
    const lastAttempt = Date.parse(state.last_attempt_at);
    const now = Date.now();
    // Failed reads count too, so restarting after a failure cannot trigger
    // another automatic read before the next interval.
    const remaining = Number.isFinite(lastAttempt)
      ? this.autoSyncIntervalMs - Math.max(0, now - lastAttempt)
      : 0;
    this._scheduleAutoSync(Math.max(this.autoStartDelayMs, remaining));
  }

  stop() {
    this._started = false;
    this._clearTimer();
    this._abortActiveSync();
  }

  async shutdown() {
    this.stop();
    if (this._current) {
      try { await this._current; } catch (_) {}
    }
  }

  _invalidateDerivedCaches() {
    this._supplementView = null;
    this._fusionCache = null;
  }

  selectWorkspace(scopeKey) {
    if (!scopeKey) {
      throw new OfficialAccountError(ERROR_CATEGORIES.SCHEMA_MISMATCH, 'workspaceScopeKey is required');
    }
    const heads = this.ledger.listWorkspaces({ includeUnbound: false });
    if (!heads.some((h) => h.workspace_scope_key === scopeKey)) {
      throw new OfficialAccountError(ERROR_CATEGORIES.SCHEMA_MISMATCH, 'Unknown workspace');
    }
    this.adapter.setActiveWorkspace(scopeKey);
    this._abortActiveSync();
    this._invalidateDerivedCaches();
    return { active_workspace_scope_key: scopeKey };
  }

  unbindWorkspace(scopeKey) {
    if (!scopeKey) {
      throw new OfficialAccountError(ERROR_CATEGORIES.SCHEMA_MISMATCH, 'workspaceScopeKey is required');
    }
    const res = this.adapter.unbindWorkspace(scopeKey);
    this._abortActiveSync();
    this._invalidateDerivedCaches();
    return res;
  }

  /**
   * TT-OAI-V4 W08: record which official workspace this installation tracks.
   * The binding is built from the ledger's own identity fingerprint and is
   * never derived from a plan name, device name or the active pointer.
   */
  bindWorkspace(scopeKey, { source = 'api' } = {}) {
    if (!scopeKey) {
      throw new OfficialAccountError(ERROR_CATEGORIES.SCHEMA_MISMATCH, 'workspaceScopeKey is required');
    }
    const heads = this.ledger.listWorkspaces({ includeUnbound: false });
    if (!heads.some((h) => h.workspace_scope_key === scopeKey)) {
      throw new OfficialAccountError(ERROR_CATEGORIES.SCHEMA_MISMATCH, 'Unknown workspace');
    }
    const evaluatedAt = trustedNowDate(this.now()) || new Date();
    const view = this.ledger.getCurrentView(scopeKey, {
      now: evaluatedAt,
      staleThresholdMs: this.staleThresholdMs
    });
    if (!view) {
      throw new OfficialAccountError(ERROR_CATEGORIES.SCHEMA_MISMATCH, 'Workspace has no readable snapshot');
    }
    const binding = buildBinding(view, { source, boundAt: evaluatedAt.toISOString() });
    if (!binding) {
      throw new OfficialAccountError(ERROR_CATEGORIES.SCHEMA_MISMATCH, 'Workspace identity is not bindable');
    }
    const saved = this.ledger.setBoundWorkspace(binding);
    this._invalidateDerivedCaches();
    return { binding: saved };
  }

  unbindLedgerBinding() {
    this.ledger.setBoundWorkspace(null);
    this._invalidateDerivedCaches();
    return { binding: null };
  }

  rebindWorkspace(scopeKey) {
    if (!scopeKey) {
      throw new OfficialAccountError(ERROR_CATEGORIES.SCHEMA_MISMATCH, 'workspaceScopeKey is required');
    }
    const head = this.adapter.rebindWorkspace(scopeKey);
    this._abortActiveSync();
    if (head) this.adapter.setActiveWorkspace(scopeKey);
    this._invalidateDerivedCaches();
    return { rebound: Boolean(head), workspace_scope_key: scopeKey };
  }

  syncNow({ reason = 'manual', forceDiscovery = false } = {}) {
    if (!this.ledger.isEnabled()) {
      return Promise.resolve({ ok: false, error: { category: ERROR_CATEGORIES.DISABLED } });
    }
    if (this._current) {
      return this._current.then(() => this._redactForCaller(this._lastSyncResult));
    }
    if (forceDiscovery) this._discoveryCache = null;
    this._lastReason = reason;
    const controller = new AbortController();
    this._abortController = controller;
    let resolveOuter;
    const outer = new Promise((resolve) => { resolveOuter = resolve; });
    this._current = outer;
    (async () => {
      let rawResult;
      try {
        rawResult = await this.adapter.sync({ signal: controller.signal });
      } catch (err) {
        rawResult = {
          ok: false,
          error: { category: categoryOf(err) }
        };
      }
      if (this._abortController === controller) this._abortController = null;
      const redacted = redactSyncResult(rawResult);
      this._lastSyncResult = redacted;
      const ok = Boolean(rawResult && rawResult.ok);
      if (rawResult && (rawResult.ok || rawResult.headChanged || rawResult.switchDetected)) {
        this._invalidateDerivedCaches();
      }
      if (ok || (rawResult && rawResult.discarded)) {
        this._consecutiveFailures = 0;
      } else {
        this._consecutiveFailures += 1;
      }
      this._current = null;
      if (this._started && this.ledger.isEnabled()) {
        this._scheduleAutoSync(this._nextAutoDelayMs(ok));
      } else {
        this._clearTimer();
      }
      resolveOuter(redacted);
    })().catch((err) => {
      this._current = null;
      const redacted = { ok: false, error: { category: categoryOf(err) } };
      this._lastSyncResult = redacted;
      resolveOuter(redacted);
    });
    return outer;
  }

  _redactForCaller(result) {
    return result || { ok: false, error: { category: ERROR_CATEGORIES.UNKNOWN } };
  }

  _buildView(view) {
    const { snapshot, head, stale, pendingRevision, lastErrorCategory, lastAttemptAt } = view;
    const summary = snapshot.summary || {};
    const summaryPresence = normalizeSummaryPresence(snapshot.summary_presence);
    const daily = (snapshot.daily_buckets || []).map((b) => {
      const tokens = typeof b.tokens === 'string' ? b.tokens : String(b.tokens);
      const positive = isPositiveIntegerString(tokens);
      return {
        date: b.date,
        tokens,
        is_explicit_zero: tokens === '0',
        is_positive: positive
      };
    });
    const activeObservedDays = daily.filter((d) => d.is_positive).length;
    const coverage = snapshot.coverage || {};
    return {
      workspace_scope_key: view.workspaceScopeKey,
      workspace_short_id: String(view.workspaceScopeKey || '').slice(-6),
      stale: Boolean(stale),
      stale_threshold_ms: view.staleThresholdMs,
      captured_at: snapshot.captured_at,
      received_at: snapshot.received_at,
      recorded_at: snapshot.recorded_at || null,
      last_success_at: head.last_success_at || snapshot.received_at,
      last_attempt_at: lastAttemptAt || null,
      last_error_category: lastErrorCategory || null,
      official_timezone_status: snapshot.official_timezone_status || 'unknown',
      summary: {
        lifetime_tokens: summary.lifetimeTokens ?? null,
        peak_daily_tokens: summary.peakDailyTokens ?? null,
        longest_running_turn_sec: summary.longestRunningTurnSec ?? null,
        current_streak_days: summary.currentStreakDays ?? null,
        longest_streak_days: summary.longestStreakDays ?? null
      },
      summary_presence: summaryPresence,
      daily_buckets_state: snapshot.daily_buckets_state || 'missing',
      daily,
      active_observed_days: activeObservedDays,
      coverage,
      consistency: snapshot.consistency || null,
      data_state: snapshot.data_state || null,
      trust_state: snapshot.trust_state || null,
      account: {
        account_type: snapshot.account_type || null,
        plan_type: snapshot.plan_type || null,
        plan_label: normalizePlanLabel(snapshot.plan_type)
      },
      identity: {
        identity_stability: snapshot.identity && snapshot.identity.identity_stability
          ? snapshot.identity.identity_stability
          : 'unverified',
        observed_scope_hash: snapshot.identity
          && typeof snapshot.identity.observed_scope_hash === 'string'
          && /^[0-9a-f]{8,64}$/i.test(snapshot.identity.observed_scope_hash.trim())
          ? snapshot.identity.observed_scope_hash.trim().toLowerCase()
          : null,
        merge_eligible: false,
        merge_blocked_reason: snapshot.identity && snapshot.identity.merge_blocked_reason
          ? snapshot.identity.merge_blocked_reason
          : 'workspace_or_member_identity_not_proven',
        workspace_identity_stable: Boolean(snapshot.identity && snapshot.identity.workspace_identity_stable)
      },
      client: {
        kind: snapshot.client ? snapshot.client.kind || null : null,
        version: snapshot.client ? snapshot.client.version || null : null,
        protocol_version: snapshot.client ? snapshot.client.protocol_version || snapshot.protocol_version || PROTOCOL_VERSION : PROTOCOL_VERSION
      },
      source: {
        id: snapshot.source || null,
        protocol_version: snapshot.protocol_version || PROTOCOL_VERSION
      },
      revision: {
        count: head.revision_count || 1,
        pending_confirmation: Boolean(pendingRevision),
        ordering_certainty: head.ordering_certainty || 'server_order_unknown',
        cross_device_consistency: head.cross_device_consistency || 'not_guaranteed_without_server_order',
        history_window_guaranteed: Boolean(coverage && coverage.historyWindowGuaranteed === true)
      }
    };
  }

  _buildFusionPreview(current, rawView, rawViews = null, evaluatedAtInput = null) {
    if (!current) return null;
    const evaluatedAt = trustedNowDate(evaluatedAtInput === null
      ? (typeof this.now === 'function' ? this.now() : new Date())
      : evaluatedAtInput);
    if (!evaluatedAt) {
      return {
        algorithm_version: FUSION_ALGORITHM_VERSION,
        status: 'independent_only',
        official_included: false,
        exact_total_tokens: null,
        lower_bound_tokens: null,
        upper_bound_tokens: null,
        local_total_tokens: null,
        unreconciled_tokens: null,
        reasons: ['trusted_evaluation_time_invalid'],
        mode: 'preview_read_only',
        local_source: 'error',
        contract: buildFusionDataContract(null)
      };
    }
    const accountAlias = rawView && rawView.snapshot && rawView.snapshot.identity
      ? rawView.snapshot.identity.account_alias || null
      : null;
    const workspaceAlias = rawView && rawView.snapshot && rawView.snapshot.identity
      ? rawView.snapshot.identity.workspace_alias || null
      : null;
    const officialContext = buildOfficialFusionInput(current, { accountAlias, workspaceAlias });
    const rawList = Array.isArray(rawViews) && rawViews.length > 0
      ? rawViews
      : (rawView ? [rawView] : []);
    let local = { rows: [], source: 'not_configured', rowsByWorkspace: null };
    try {
      if (this.localFusionRowsProvider) {
        const provided = this.localFusionRowsProvider({
          officialAccountAlias: accountAlias,
          official: officialContext,
          workspaceCount: rawList.length,
          now: evaluatedAt
        });
        if (provided && (Array.isArray(provided.rows) || provided.rowsByWorkspace)) {
          const signature = provided.signature != null ? String(provided.signature) : null;
          const cacheHit = signature
            && this._fusionCache
            && this._fusionCache.key === signature
            && this._fusionCache.provider === this.localFusionRowsProvider
            && this._fusionCache.evaluated_at === evaluatedAt.toISOString();
          if (cacheHit) {
            local = this._fusionCache.local;
          } else {
            local = {
              rows: Array.isArray(provided.rows) ? provided.rows : [],
              rowsByWorkspace: provided.rowsByWorkspace || null,
              source: provided.source || 'local_ledger'
            };
            if (signature) {
              this._fusionCache = {
                key: signature,
                provider: this.localFusionRowsProvider,
                evaluated_at: evaluatedAt.toISOString(),
                local
              };
            }
          }
        }
      }
    } catch (_) {
      local = { rows: [], source: 'error', rowsByWorkspace: null };
    }
    // TT-OAI-V4 W02: derive the official-only supplement from the SAME official
    // view and the SAME local rows the fusion preview just resolved, so the two
    // numbers can never disagree about what "local" means.
    //
    // The preview builder is also exercised through a bare collaborator stub in
    // the W10 contract tests, so the recording step must stay optional: a stub
    // without the writer still has to be able to prove the fail-closed branches.
    if (typeof this._recordSupplement === 'function') {
      this._recordSupplement({
        view: current,
        accountAlias,
        workspaceAlias,
        localRows: local.rows,
        localSource: local.source,
        evaluatedAt
      });
    }
    const unavailableLocalSources = new Set(['error', 'missing', 'not_configured']);
    if (!this.localFusionRowsProvider || unavailableLocalSources.has(local.source)) {
      // Fail-closed: an unreadable/missing/not-configured local ledger is NOT
      // evidence of zero local usage. Never let official data look exact or
      // produce bounds against an empty placeholder ledger.
      return {
        algorithm_version: FUSION_ALGORITHM_VERSION,
        status: 'independent_only',
        official_included: false,
        exact_total_tokens: null,
        lower_bound_tokens: null,
        upper_bound_tokens: null,
        local_total_tokens: null,
        unreconciled_tokens: null,
        reasons: ['local_ledger_unavailable'],
        mode: 'preview_read_only',
        local_source: local.source,
        contract: buildFusionDataContract(null)
      };
    }
    try {
      let result;
      let localSource = local.source;
      if (rawList.length > 1) {
        // Multiple official workspaces exist. The same unpartitioned local rows
        // must never be attributed to more than one official workspace; only
        // an explicit per-workspace partition (or the safe withheld result) is
        // accepted here.
        const officials = rawList.map((view) => buildOfficialFusionInput(this._buildView(view), {
          accountAlias: view && view.snapshot && view.snapshot.identity
            ? view.snapshot.identity.account_alias || null
            : null,
          workspaceAlias: view && view.snapshot && view.snapshot.identity
            ? view.snapshot.identity.workspace_alias || null
            : null
        }));
        const partitioned = local.rowsByWorkspace && typeof local.rowsByWorkspace === 'object'
          ? local.rowsByWorkspace
          : null;
        const set = computeFusionSet({
          officials,
          localRows: local.rows,
          localRowsByWorkspace: partitioned,
          now: evaluatedAt
        });
        const picked = set.per_workspace.find((entry) => entry.workspace_scope_key === current.workspace_scope_key)
          || set.per_workspace[0];
        result = picked ? picked.result : null;
        if (!partitioned) localSource = 'withheld_unpartitioned_workspaces';
      } else {
        result = computeFusionPreview({ currentView: current, accountAlias, localRows: local.rows, now: evaluatedAt });
      }
      return {
        ...result,
        mode: 'preview_read_only',
        local_source: localSource,
        contract: buildFusionDataContract(result)
      };
    } catch (_) {
      return {
        algorithm_version: FUSION_ALGORITHM_VERSION,
        status: 'independent_only',
        official_included: false,
        exact_total_tokens: null,
        reasons: ['fusion_preview_failed'],
        mode: 'preview_read_only',
        local_source: local.source,
        contract: buildFusionDataContract(null)
      };
    }
  }

  /**
   * TT-OAI-V4 W02: record the current official-only supplement.
   *
   * A missing/unreadable local ledger is passed through as `null` so the
   * engine fails closed instead of treating "unknown local usage" as "no local
   * usage" (which would add the whole official total and double count).
   */
  _recordSupplement({ view, accountAlias = null, workspaceAlias = null, localRows = null, localSource = null, evaluatedAt = null } = {}) {
    const computedAtMs = evaluatedAt instanceof Date ? evaluatedAt.getTime() : this.now();
    const unavailableLocal = typeof localSource === 'string'
      && (localSource === 'error' || localSource === 'missing' || localSource === 'not_configured');
    let supplement;
    try {
      const official = view ? buildOfficialFusionInput(view, { accountAlias, workspaceAlias }) : null;
      supplement = computeOfficialSupplement({
        official,
        localRows: unavailableLocal ? null : (Array.isArray(localRows) ? localRows : null)
      });
    } catch (_) {
      supplement = computeOfficialSupplement({ official: null, localRows: null });
      supplement.reasons = ['supplement_computation_failed'];
    }
    this._supplementView = {
      computed_at_ms: computedAtMs,
      computed_at: new Date(computedAtMs).toISOString(),
      workspace_scope_key: supplement.workspace_scope_key || null,
      supplement
    };
    return supplement;
  }

  /**
   * Read-only supplement view consumed by the home-total endpoint.
   * Cached for `supplementTtlMs`; `force` recomputes from live files.
   */
  getSupplementView({ force = false } = {}) {
    const nowMs = this.now();
    const cached = this._supplementView;
    if (!force && cached && Number.isFinite(nowMs)
      && nowMs - cached.computed_at_ms >= 0
      && nowMs - cached.computed_at_ms < this.supplementTtlMs) {
      return cached.supplement;
    }
    try {
      this.getDashboardPayload();
    } catch (_) {
      return null;
    }
    return this._supplementView ? this._supplementView.supplement : null;
  }

  getDashboardPayload({ probeDiscovery = false } = {}) {    const evaluatedAt = trustedNowDate(this.now());
    if (!evaluatedAt) throw new OfficialAccountError(ERROR_CATEGORIES.UNKNOWN, 'trusted_evaluation_time_invalid');
    const state = this.ledger.loadState();
    if (probeDiscovery && !this._discoveryCache) this._getDiscovery({ force: false });
    const heads = this.ledger.listWorkspaces({ includeUnbound: false });
    const rawViews = heads
      .map((head) => this.ledger.getCurrentView(head.workspace_scope_key, {
        now: evaluatedAt,
        staleThresholdMs: this.staleThresholdMs
      }))
      .filter(Boolean);
    const views = rawViews.map((view) => this._buildView(view));
    const activeKey = state.active_workspace_scope_key
      || (this.adapter && this.adapter._activeWorkspaceKey)
      || null;
    // TT-OAI-V4 W08: the tracked (bound) ledger wins over the active pointer.
    // An automatic workspace switch only moves `active_workspace_scope_key`; it
    // must never move the ledger that feeds the supplement.
    const binding = state.bound_workspace || null;
    const evaluation = evaluateBinding(binding, rawViews);
    let current = null;
    let currentRaw = null;
    if (evaluation.status === BINDING_STATUS.BOUND) {
      current = views.find((v) => v.workspace_scope_key === evaluation.workspace_scope_key) || null;
      currentRaw = rawViews.find((v) => v.workspaceScopeKey === evaluation.workspace_scope_key) || null;
    } else if (!binding) {
      // Legacy behaviour when no binding was ever recorded.
      current = views.find((v) => v.workspace_scope_key === activeKey) || views[0] || null;
      currentRaw = current
        ? rawViews.find((v) => v.workspaceScopeKey === current.workspace_scope_key) || null
        : null;
    }
    // A recorded binding that cannot be resolved fails closed: no fusion, no
    // supplement, and the reason is visible in `binding.status`. Falling back to
    // another workspace here would silently move the number the owner tracks.
    if (!current) {
      this._invalidateDerivedCaches();
    }
    const fusion = this._buildFusionPreview(current, currentRaw, rawViews, evaluatedAt);
    const prefs = this._loadPreferences();

    return {
      schema_version: DASHBOARD_SCHEMA_VERSION,
      generated_at: evaluatedAt.toISOString(),
      service: {
        enabled: Boolean(state.enabled),
        started: Boolean(this._started),
        sync_in_progress: Boolean(this._current),
        last_reason: this._lastReason,
        last_attempt_at: state.last_attempt_at || null,
        last_error_category: state.last_error_category || null,
        last_error_at: state.last_error_at || null,
        last_sync_result: this._lastSyncResult || null,
        consecutive_failures: this._consecutiveFailures,
        auto_sync: {
          interval_ms: this.autoSyncIntervalMs,
          next_at: toIsoOrNull(this._nextAutoSyncAtMs),
          backoff_ms: this._nextAutoDelayMs(false),
          max_backoff_ms: this.maxAutoBackoffMs
        },
        capability: this._capabilityView(),
        binary_preference: prefs.binary_preference,
        stale_threshold_ms: this.staleThresholdMs,
        protocol_version: PROTOCOL_VERSION
      },
      current,
      workspaces: views.map((v) => ({
        workspace_scope_key: v.workspace_scope_key,
        workspace_short_id: v.workspace_short_id,
        plan_label: v.account.plan_label,
        stale: v.stale,
        captured_at: v.captured_at,
        last_success_at: v.last_success_at,
        pending_confirmation: v.revision.pending_confirmation
      })),
      active_workspace_scope_key: activeKey,
      // The ledger the supplement/home total actually follow. Equal to the
      // active workspace only when no binding was recorded.
      current_workspace_scope_key: current ? current.workspace_scope_key : null,
      binding: bindingSummary(evaluation, binding),
      fusion,
      // TT-OAI-V4 W02: official-only supplement (see supplement.js). This is a
      // derived view: it never adds a fake session/model/device/request/cost
      // record, and only ONE official workspace may feed the home total —
      // additional workspaces are listed but explicitly not counted, because a
      // Team workspace can sit on top of a personal Plus account and their
      // ledgers cannot be assumed independent.
      supplement: this._supplementView
        ? {
            ...this._supplementView.supplement,
            included_in_home_total: this._supplementView.supplement.status === 'computed',
            other_workspaces: rawViews
              .filter((v) => !current || v.workspaceScopeKey !== current.workspace_scope_key)
              .map((v) => ({
                workspace_scope_key: v.workspaceScopeKey,
                plan_type: v.snapshot && v.snapshot.plan_type ? v.snapshot.plan_type : null,
                official_total_tokens: v.snapshot && v.snapshot.summary
                  && (v.snapshot.summary.lifetimeTokens != null || v.snapshot.summary.lifetime_tokens != null)
                  ? String(v.snapshot.summary.lifetimeTokens != null
                    ? v.snapshot.summary.lifetimeTokens
                    : v.snapshot.summary.lifetime_tokens)
                  : null,
                counted: false,
                reason: 'official_workspace_overlap_not_excludable'
              }))
          }
        : null,
      isolation: {
        independent_from_codex_tool_ledger: true,
        // The RAW official lifetime is still never added to the home total (it
        // would double count every locally recorded session). Only the derived
        // `supplement` — official minus locally evidenced overlap — is added,
        // and `supplement.included_in_home_total` says whether it actually is.
        included_in_home_total: false,
        raw_payload_stored: false,
        auth_tokens_read: false,
        generation_methods_called: false,
        hourly_data_fabricated: false,
        missing_bucket_treated_as_zero: false,
        cross_device_auto_merge: false
      }
    };
  }
}

module.exports = {
  OfficialAccountSyncService,
  DASHBOARD_SCHEMA_VERSION,
  DEFAULT_AUTO_SYNC_INTERVAL_MS,
  DEFAULT_AUTO_START_DELAY_MS,
  DEFAULT_DISCOVERY_CACHE_MS,
  MAX_AUTO_BACKOFF_MS,
  redactSyncResult
};
