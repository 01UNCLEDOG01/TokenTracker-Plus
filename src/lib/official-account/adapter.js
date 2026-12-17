'use strict';

const { OfficialAccountError, ERROR_CATEGORIES, isOfficialAccountError, categoryOf, sanitizeErrorDetailCode } = require('./errors');
const { OfficialAccountLedger } = require('./ledger');
const { AppServerClient } = require('./app-server-client');
const { discoverCodexBinary } = require('./binary-discovery');
const { extractIdentity, identityContextFingerprint, extractUsage, PROTOCOL_VERSION } = require('./whitelist');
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
    this.ledger = options.ledger || new OfficialAccountLedger({
      dataDir: options.dataDir,
      now: this.now,
      atomicWriteJson: options.atomicWriteJson
    });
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
      const code = sanitizeErrorDetailCode(err.details.code);
      if (code) details.code = code;
      if (Number.isInteger(err.details.exitCode)) details.exitCode = err.details.exitCode;
      if (typeof err.details.exitSignal === 'string') details.exitSignal = err.details.exitSignal.slice(0, 32);
      base.details = details;
    }
    return base;
  }

  sync({ signal, binary, capturedAt } = {}) {
    let enabled;
    try {
      enabled = this.isEnabled();
    } catch (err) {
      return Promise.resolve({ ok: false, error: this._redactedError(err) });
    }
    if (!enabled) {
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
      if (error.category === ERROR_CATEGORIES.STALE_GENERATION || this._generation !== generation) {
        return {
          ok: false,
          discarded: true,
          error: error.category === ERROR_CATEGORIES.STALE_GENERATION
            ? error
            : { category: ERROR_CATEGORIES.STALE_GENERATION },
          generationAtStart: generation,
          generationNow: this._generation
        };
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
      const meta = raw.metadata || {};
      if (!raw.accountConfirm) {
        throw new OfficialAccountError(ERROR_CATEGORIES.SCHEMA_MISMATCH, 'account/read confirmation response missing');
      }
      const confirmIdentity = extractIdentity(raw.accountConfirm);
      if (Number.isInteger(meta.accountUpdatedNotifications) && meta.accountUpdatedNotifications > 0) {
        // Real Codex versions emit account/updated with {authMode, planType}
        // as a metadata refresh, so a notification alone is not proof of an
        // external switch. It is safe to accept only when its non-sensitive
        // metadata is fully recognized and consistent with both identity reads.
        if (meta.accountUpdatedUnrecognizedShape) {
          throw new OfficialAccountError(ERROR_CATEGORIES.ACCOUNT_CONTEXT_CHANGED, 'Unrecognized account/updated notification shape during read');
        }
        const authModes = Array.isArray(meta.accountUpdatedAuthModes) ? meta.accountUpdatedAuthModes : [];
        for (const mode of authModes) {
          if (mode !== 'chatgpt') {
            throw new OfficialAccountError(ERROR_CATEGORIES.ACCOUNT_CONTEXT_CHANGED, 'account/updated authentication mode changed during read');
          }
        }
        const plans = Array.isArray(meta.accountUpdatedPlanTypes) ? meta.accountUpdatedPlanTypes : [];
        for (const plan of plans) {
          if (plan !== null && identity.planType !== null && plan !== identity.planType) {
            throw new OfficialAccountError(ERROR_CATEGORIES.ACCOUNT_CONTEXT_CHANGED, 'account/updated plan metadata changed during read');
          }
        }
        // Codex 0.178 Desktop emits "workspaceRoutingReady" when routing is
        // initialized; any other reason is treated as an unverified change.
        const reasons = Array.isArray(meta.accountUpdatedReasons) ? meta.accountUpdatedReasons : [];
        for (const reason of reasons) {
          if (reason !== 'workspaceRoutingReady') {
            throw new OfficialAccountError(ERROR_CATEGORIES.ACCOUNT_CONTEXT_CHANGED, 'account/updated reason is not a recognized benign refresh');
          }
        }
      }
      if (identityContextFingerprint(identity) !== identityContextFingerprint(confirmIdentity)) {
        throw new OfficialAccountError(ERROR_CATEGORIES.ACCOUNT_CONTEXT_CHANGED, 'Account identity changed between usage read and confirmation');
      }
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

      // P1-02: another process may have disabled or unbound the workspace
      // while the official read was in flight. The ledger re-checked control
      // state under its lock; discard without marking attempt/success so no
      // active workspace or head attribution is rewritten.
      if (appendResult.status === 'disabled') {
        return {
          ok: false,
          discarded: true,
          status: 'disabled',
          headChanged: false,
          error: { category: ERROR_CATEGORIES.DISABLED },
          generationAtStart: generation,
          generationNow: this._generation,
          workspaceScopeKey: null,
          snapshotId: null,
          contentHash: null,
          capturedAt: capturedIso,
          receivedAt: receivedIso,
          metadata: {
            attempts: attemptCount,
            clientKind: selected.kind,
            clientVersion: selected.version,
            protocolVersion: PROTOCOL_VERSION,
            durationMs: Number.isFinite(meta.durationMs) ? meta.durationMs : null,
            accountContextConfirmed: true
          }
        };
      }
      if (appendResult.status === 'unbound_ignored') {
        return {
          ok: true,
          discarded: true,
          status: 'unbound_ignored',
          headChanged: false,
          workspaceScopeKey: appendResult.workspaceScopeKey || null,
          snapshotId: appendResult.snapshotId || null,
          contentHash: appendResult.contentHash || null,
          reason: appendResult.reason || null,
          generationAtStart: generation,
          generationNow: this._generation,
          capturedAt: capturedIso,
          receivedAt: receivedIso,
          metadata: {
            attempts: attemptCount,
            clientKind: selected.kind,
            clientVersion: selected.version,
            protocolVersion: PROTOCOL_VERSION,
            durationMs: Number.isFinite(meta.durationMs) ? meta.durationMs : null,
            accountContextConfirmed: true
          }
        };
      }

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
          accountIdentityStable: identity.accountIdentityStable,
          workspaceAlias: identity.workspaceAlias,
          workspaceIdentityStable: identity.workspaceIdentityStable,
          workspaceScopeKey: appendResult.workspaceScopeKey || null,
          observedScopeHash: identity.observedScopeHash,
          identityStability: identity.identityStability,
          mergeEligible: identity.mergeEligible,
          mergeBlockedReason: identity.mergeBlockedReason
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
          serverRequestsIgnored: Number.isInteger(meta.serverRequestsIgnored) ? meta.serverRequestsIgnored : 0,
          accountContextConfirmed: true,
          accountUpdatedNotifications: Number.isInteger(meta.accountUpdatedNotifications) ? meta.accountUpdatedNotifications : 0,
          accountUpdatedMetadataConsistent: Number.isInteger(meta.accountUpdatedNotifications) && meta.accountUpdatedNotifications > 0
        }
      };
    } catch (err) {
      const error = this._redactedError(err);
      if (this._generation !== generation) {
        return {
          ok: false,
          discarded: true,
          error: { category: ERROR_CATEGORIES.STALE_GENERATION },
          generationAtStart: generation,
          generationNow: this._generation,
          metadata: { attempts: attemptCount, clientKind: selected.kind, clientVersion: selected.version }
        };
      }
      const anchorUnpersisted = error.category === ERROR_CATEGORIES.LEDGER_IO_ERROR &&
        error.details && error.details.code === 'INSTALLATION_ANCHOR_PERSIST_FAILED';
      if (!anchorUnpersisted) {
        this.ledger.markAttempt({ ok: false, errorCategory: error.category, at: this.now() });
      }
      if (error.category === ERROR_CATEGORIES.ACCOUNT_CONTEXT_CHANGED) {
        return {
          ok: false,
          discarded: true,
          error,
          metadata: { attempts: attemptCount, clientKind: selected.kind, clientVersion: selected.version }
        };
      }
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