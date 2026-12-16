'use strict';

const { OfficialAccountError, ERROR_CATEGORIES, isOfficialAccountError, categoryOf } = require('./errors');
const { OfficialAccountLedger } = require('./ledger');
const { AppServerClient } = require('./app-server-client');
const { discoverCodexBinary } = require('./binary-discovery');
const { extractIdentity, extractUsage, PROTOCOL_VERSION } = require('./whitelist');
const { runWithRetry, defaultSleep } = require('./retry');

/**
 * High-level isolated adapter: binary discovery, read-only App Server call,
 * generation-guarded account attribution, and immutable official account ledger.
 */
class OfficialAccountAdapter {
  constructor(options = {}) {
    if (!options.dataDir && !options.ledger) {
      throw new OfficialAccountError(ERROR_CATEGORIES.LEDGER_IO_ERROR, 'dataDir is required');
    }
    this.now = options.now || (() => new Date());
    this.ledger = options.ledger || new OfficialAccountLedger({ dataDir: options.dataDir, now: this.now });
    this.binaryOptions = options.binaryOptions || {};
    this.discoverBinaryImpl = options.discoverBinaryImpl || ((opts) => discoverCodexBinary({ ...this.binaryOptions, ...opts }));
    this.clientFactory = options.clientFactory || ((selected) => {
      const client = new AppServerClient({
        executable: selected.path,
        spawnImpl: options.spawnImpl,
        env: options.env,
        cwd: options.cwd,
        requestTimeoutMs: options.requestTimeoutMs,
        usageTimeoutMs: options.usageTimeoutMs,
        totalTimeoutMs: options.totalTimeoutMs,
        maxResponseBytes: options.maxResponseBytes,
        shutdownGraceMs: options.shutdownGraceMs,
        killGraceMs: options.killGraceMs,
        now: options.monotonicNow
      });
      client.executableKind = selected.kind;
      client.clientVersion = selected.version;
      return client;
    });
    this.sleep = options.sleep || defaultSleep;
    this.retryOptions = options.retryOptions || {};
    this.staleThresholdMs = options.staleThresholdMs;
    this._generation = 1;
    this._inflight = null;
    const state = this.ledger.loadState();
    this._activeWorkspaceKey = state.active_workspace_scope_key || null;
  }

  get generation() {
    return this._generation;
  }

  isEnabled() {
    return this.ledger.isEnabled();
  }

  enable() {
    const res = this.ledger.setEnabled(true);
    return { enabled: res.enabled };
  }

  disable() {
    this._generation += 1;
    this._activeWorkspaceKey = null;
    const res = this.ledger.setEnabled(false);
    return { enabled: res.enabled };
  }

  setActiveWorkspace(workspaceScopeKey) {
    this._generation += 1;
    this._activeWorkspaceKey = workspaceScopeKey || null;
    this.ledger.setActiveWorkspace(workspaceScopeKey || null);
    this._inflight = null;
    return { generation: this._generation, activeWorkspaceScopeKey: this._activeWorkspaceKey };
  }

  unbindWorkspace(workspaceScopeKey, options = {}) {
    this._generation += 1;
    if (!workspaceScopeKey || this._activeWorkspaceKey === workspaceScopeKey) this._activeWorkspaceKey = null;
    this._inflight = null;
    return this.ledger.unbindWorkspace(workspaceScopeKey, options);
  }

  rebindWorkspace(workspaceScopeKey) {
    this._generation += 1;
    this._inflight = null;
    return this.ledger.rebindWorkspace(workspaceScopeKey, { now: this.now() });
  }

  _redactedError(err) {
    const category = categoryOf(err);
    const base = { category };
    if (isOfficialAccountError(err) && err.details) {
      const details = {};
      if (Number.isInteger(err.details.rpcCode)) details.rpcCode = err.details.rpcCode;
      if (err.details.code && typeof err.details.code === 'string') details.code = err.details.code.slice(0, 32);
      if (Number.isInteger(err.details.exitCode)) details.exitCode = err.details.exitCode;
      if (typeof err.details.exitSignal === 'string') details.exitSignal = err.details.exitSignal.slice(0, 32);
      base.details = details;
    }
    return base;
  }

  sync({ signal, binary, capturedAt } = {}) {
    if (!this.isEnabled()) {
      return Promise.resolve({ ok: false, error: { category: ERROR_CATEGORIES.DISABLED } });
    }
    if (this._inflight && this._inflight.generation === this._generation) {
      return this._inflight.promise;
    }
    const generation = this._generation;
    const promise = this._runSync({ signal, binary, capturedAt, generation }).finally(() => {
      if (this._inflight && this._inflight.promise === promise) this._inflight = null;
    });
    this._inflight = { generation, promise };
    return promise;
  }

  async _runSync({ signal, binary, capturedAt, generation }) {
    let selected;
    try {
      const discovery = this.discoverBinaryImpl({ overridePath: binary || undefined });
      selected = discovery && discovery.selected ? discovery.selected : null;
      if (!selected) {
        throw new OfficialAccountError(ERROR_CATEGORIES.CODEX_NOT_FOUND, 'No usable Codex executable found');
      }
    } catch (err) {
      const error = this._redactedError(err);
      this.ledger.markAttempt({ ok: false, errorCategory: error.category, at: this.now() });
      return { ok: false, error };
    }

    let attemptCount = 0;
    let raw;
    try {
      raw = await runWithRetry(async (attempt) => {
        attemptCount = attempt;
        if (this._generation !== generation) {
          throw new OfficialAccountError(ERROR_CATEGORIES.STALE_GENERATION, 'Account context changed during read');
        }
        const client = this.clientFactory(selected);
        if (client && !client.executableKind) client.executableKind = selected.kind;
        if (client && !client.clientVersion) client.clientVersion = selected.version;
        const result = await client.readAccountAndUsage({ signal });
        if (this._generation !== generation) {
          throw new OfficialAccountError(ERROR_CATEGORIES.STALE_GENERATION, 'Account context changed during read');
        }
        return result;
      }, {
        maxAttempts: this.retryOptions.maxAttempts ?? 3,
        baseMs: this.retryOptions.baseMs ?? 500,
        capMs: this.retryOptions.capMs ?? 10000,
        jitter: this.retryOptions.jitter,
        sleep: this.sleep,
        signal,
        onAttempt: this.retryOptions.onAttempt
      });
    } catch (err) {
      const error = this._redactedError(err);
      if (error.category === ERROR_CATEGORIES.STALE_GENERATION) {
        return { ok: false, discarded: true, error, generationAtStart: generation, generationNow: this._generation };
      }
      this.ledger.markAttempt({ ok: false, errorCategory: error.category, at: this.now() });
      return { ok: false, error, metadata: { attempts: attemptCount, clientKind: selected.kind, clientVersion: selected.version } };
    }

    try {
      if (this._generation !== generation) {
        return {
          ok: false,
          discarded: true,
          error: { category: ERROR_CATEGORIES.STALE_GENERATION },
          generationAtStart: generation,
          generationNow: this._generation
        };
      }
      const identity = extractIdentity(raw.account);
      const usage = extractUsage(raw.usage);
      if (this._generation !== generation) {
        return {
          ok: false,
          discarded: true,
          error: { category: ERROR_CATEGORIES.STALE_GENERATION },
          generationAtStart: generation,
          generationNow: this._generation
        };
      }
      const meta = raw.metadata || {};
      const receivedDate = this.now();
      const capturedMs = capturedAt
        ? Date.parse(capturedAt)
        : (Number.isFinite(meta.finishedAtMs) ? meta.finishedAtMs : receivedDate.getTime());
      const capturedIso = new Date(Number.isFinite(capturedMs) ? capturedMs : receivedDate.getTime()).toISOString();
      const receivedIso = receivedDate.toISOString();

      const appendResult = this.ledger.appendSnapshot({
        identity,
        usage,
        client: {
          kind: selected.kind,
          version: selected.version,
          initializeUserAgentPresent: Boolean(meta.initializeUserAgentPresent)
        },
        capturedAt: capturedIso,
        receivedAt: receivedIso,
        now: receivedDate
      });

      const scopeForSuccess = appendResult.workspaceScopeKey &&
        appendResult.status !== 'unassigned_identity' &&
        appendResult.status !== 'unbound_ignored'
        ? appendResult.workspaceScopeKey
        : null;
      if (scopeForSuccess && this._generation !== generation) {
        return {
          ok: false,
          discarded: true,
          error: { category: ERROR_CATEGORIES.STALE_GENERATION },
          generationAtStart: generation,
          generationNow: this._generation
        };
      }
      this.ledger.markAttempt({ ok: true, at: receivedIso });
      this.ledger.markSuccess({ scopeKey: scopeForSuccess, at: receivedIso });

      let switchDetected = false;
      if (scopeForSuccess) {
        if (this._activeWorkspaceKey && this._activeWorkspaceKey !== scopeForSuccess) {
          switchDetected = true;
          this._generation += 1;
        }
        this._activeWorkspaceKey = scopeForSuccess;
      }

      return {
        ok: true,
        status: appendResult.status,
        headChanged: Boolean(appendResult.headChanged),
        discarded: false,
        workspaceScopeKey: appendResult.workspaceScopeKey,
        snapshotId: appendResult.snapshotId,
        contentHash: appendResult.contentHash,
        revisionKind: appendResult.revisionKind || null,
        pendingSnapshotId: appendResult.pendingSnapshotId || null,
        switchDetected,
        generationAfter: this._generation,
        capturedAt: capturedIso,
        receivedAt: receivedIso,
        account: {
          accountAlias: identity.accountAlias,
          planType: identity.planType,
          accountType: identity.accountType,
          accountIdentitySource: identity.accountIdentitySource,
          workspaceAlias: identity.workspaceAlias,
          workspaceScopeKey: identity.workspaceScopeKey,
          identityStability: identity.identityStability,
          mergeEligible: identity.mergeEligible
        },
        usage: {
          summary: usage.summary,
          summaryPresence: usage.summaryPresence,
          dailyBucketsState: usage.dailyBucketsState,
          dailyBuckets: usage.dailyBuckets,
          coverage: usage.coverage,
          consistency: usage.consistency,
          dataState: usage.dataState
        },
        metadata: {
          attempts: attemptCount,
          clientKind: selected.kind,
          clientVersion: selected.version,
          protocolVersion: PROTOCOL_VERSION,
          durationMs: Number.isFinite(meta.durationMs) ? meta.durationMs : null,
          childPid: Number.isInteger(meta.childPid) ? meta.childPid : null,
          exitCode: meta.exitCode ?? null,
          exitSignal: meta.exitSignal ?? null,
          stderrBytes: Number.isInteger(meta.stderrBytes) ? meta.stderrBytes : null,
          serverRequestsIgnored: Number.isInteger(meta.serverRequestsIgnored) ? meta.serverRequestsIgnored : 0
        }
      };
    } catch (err) {
      const error = this._redactedError(err);
      this.ledger.markAttempt({ ok: false, errorCategory: error.category, at: this.now() });
      return { ok: false, error, metadata: { attempts: attemptCount, clientKind: selected.kind, clientVersion: selected.version } };
    }
  }

  getStatus() {
    const state = this.ledger.loadState();
    const workspaces = this.ledger.listWorkspaces({ includeUnbound: true });
    return {
      enabled: state.enabled,
      activeWorkspaceScopeKey: this._activeWorkspaceKey,
      generation: this._generation,
      inflight: Boolean(this._inflight),
      lastAttemptAt: state.last_attempt_at,
      lastErrorCategory: state.last_error_category,
      lastErrorAt: state.last_error_at,
      workspaceCount: workspaces.filter((w) => !w.unbound_at).length,
      client: {
        protocolVersion: PROTOCOL_VERSION
      }
    };
  }

  getCurrentView(workspaceScopeKey, options = {}) {
    return this.ledger.getCurrentView(workspaceScopeKey, {
      now: options.now || this.now(),
      staleThresholdMs: options.staleThresholdMs ?? this.staleThresholdMs
    });
  }

  listViews(options = {}) {
    const now = options.now || this.now();
    return this.ledger.listWorkspaces({ includeUnbound: false })
      .map((head) => this.ledger.getCurrentView(head.workspace_scope_key, {
        now,
        staleThresholdMs: options.staleThresholdMs ?? this.staleThresholdMs
      }))
      .filter(Boolean);
  }
}

module.exports = { OfficialAccountAdapter };