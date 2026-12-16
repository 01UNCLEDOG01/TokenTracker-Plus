'use strict';

const childProcess = require('child_process');
const { OfficialAccountError, ERROR_CATEGORIES, classifyJsonRpcError } = require('./errors');
const { parseLosslessJson } = require('./lossless-json');

const CLIENT_INFO = Object.freeze({
  name: 'tt_oai_v1_w05_prototype',
  title: 'TokenTracker Plus Official Account Prototype',
  version: '1.0.0'
});

const REQUEST_IDS = Object.freeze({
  initialize: 1,
  accountRead: 2,
  accountUsageRead: 7,
  accountReadConfirm: 8
});

/**
 * One-shot read-only client for the official `codex app-server --stdio`
 * protocol. It spawns a private child process per call, never reads auth files,
 * never invokes model-generation methods, and never falls back to private APIs.
 */
class AppServerClient {
  constructor(options = {}) {
    if (!options.executable) {
      throw new OfficialAccountError(ERROR_CATEGORIES.CODEX_NOT_FOUND, 'executable is required');
    }
    this.executable = options.executable;
    this.args = Array.isArray(options.args) ? options.args : ['app-server', '--stdio'];
    this.spawnImpl = options.spawnImpl || childProcess.spawn;
    this.env = options.env || process.env;
    this.cwd = options.cwd || undefined;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10000;
    this.usageTimeoutMs = options.usageTimeoutMs ?? 15000;
    this.totalTimeoutMs = options.totalTimeoutMs ?? 30000;
    this.maxResponseBytes = options.maxResponseBytes ?? 2 * 1024 * 1024;
    this.shutdownGraceMs = options.shutdownGraceMs ?? 500;
    this.killGraceMs = options.killGraceMs ?? 1000;
    this.now = options.now || (() => Date.now());
    this.clientInfo = options.clientInfo || CLIENT_INFO;
  }

  /**
   * Performs initialize -> initialized -> account/read -> account/usage/read.
   * Returns raw protocol objects for whitelist extraction; callers must never
   * persist or log the raw account/usage payloads directly.
   */
  readAccountAndUsage({ signal } = {}) {
    return new Promise((resolve, reject) => {
      const startedAtMs = this.now();
      if (signal && signal.aborted) {
        reject(new OfficialAccountError(ERROR_CATEGORIES.CANCELLED, 'Operation cancelled'));
        return;
      }

      let child;
      try {
        child = this.spawnImpl(this.executable, this.args, {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          shell: false,
          env: this.env,
          cwd: this.cwd
        });
      } catch (err) {
        reject(new OfficialAccountError(ERROR_CATEGORIES.SPAWN_ERROR, 'Failed to spawn Codex app-server', {
          code: err && err.code ? String(err.code) : null
        }));
        return;
      }

      const state = {
        settled: false,
        child,
        childPid: child && Number.isInteger(child.pid) ? child.pid : null,
        stdoutBuf: '',
        stderrBytes: 0,
        pending: new Map(),
        nextSeq: 1,
        serverRequestsIgnored: 0,
        accountUpdatedNotifications: 0,
        accountUpdatedAuthModes: [],
        accountUpdatedPlanTypes: [],
        accountUpdatedReasons: [],
        accountUpdatedUnrecognizedShape: false,
        exited: false,
        exitInfo: null,
        killTimer: null,
        totalTimer: null,
        abortHandler: null,
        terminationPromise: null,
        startedAtMs
      };

      const clearTimers = () => {
        if (state.totalTimer) clearTimeout(state.totalTimer);
        if (state.killTimer) clearTimeout(state.killTimer);
        state.totalTimer = null;
        state.killTimer = null;
      };

      const rejectPending = (err) => {
        for (const entry of state.pending.values()) {
          if (entry.timer) clearTimeout(entry.timer);
          entry.reject(err);
        }
        state.pending.clear();
      };

      const removeAbort = () => {
        if (signal && state.abortHandler) {
          try { signal.removeEventListener('abort', state.abortHandler); } catch (_) {}
          state.abortHandler = null;
        }
      };

      const terminateChild = () => {
        if (state.terminationPromise) return state.terminationPromise;
        state.terminationPromise = new Promise((resolveTerminate) => {
          let done = false;
          const finishTerminate = () => {
            if (done) return;
            done = true;
            resolveTerminate();
          };
          try {
            if (child.stdin && typeof child.stdin.end === 'function') child.stdin.end();
          } catch (_) {}
          if (state.exited || (child && child.exitCode !== undefined && child.exitCode !== null)) {
            finishTerminate();
            return;
          }
          const hardKill = () => {
            try {
              if (child && typeof child.kill === 'function') child.kill('SIGKILL');
            } catch (_) {}
            const t = setTimeout(finishTerminate, Math.min(this.killGraceMs, 500));
            if (t.unref) t.unref();
          };
          try {
            if (child && typeof child.kill === 'function') child.kill('SIGTERM');
          } catch (_) {
            finishTerminate();
            return;
          }
          if (child && typeof child.once === 'function') {
            child.once('exit', finishTerminate);
          }
          state.killTimer = setTimeout(hardKill, Math.max(1, this.killGraceMs));
          // Do not block the event loop solely for shutdown.
          if (state.killTimer.unref) state.killTimer.unref();
        });
        return state.terminationPromise;
      };

      const finish = (err, value) => {
        if (state.settled) return;
        state.settled = true;
        clearTimers();
        removeAbort();
        const terminalErr = err || new OfficialAccountError(ERROR_CATEGORIES.PROCESS_EXIT, 'Codex app-server terminated');
        rejectPending(terminalErr);
        const finishedAtMs = this.now();
        Promise.resolve(terminateChild()).then(() => {
          if (err) {
            reject(err);
            return;
          }
          const metadata = {
            executableKind: value.executableKind || null,
            clientVersion: value.clientVersion || null,
            startedAtMs,
            finishedAtMs,
            durationMs: finishedAtMs - startedAtMs,
            childPid: state.childPid,
            exitCode: state.exitInfo ? state.exitInfo.code : null,
            exitSignal: state.exitInfo ? state.exitInfo.signal : null,
            stderrBytes: state.stderrBytes,
            serverRequestsIgnored: state.serverRequestsIgnored,
            initializeUserAgentPresent: Boolean(value.initialize && typeof value.initialize.userAgent === 'string'),
            initializePlatformKnown: Boolean(value.initialize && (value.initialize.platformFamily || value.initialize.platformOs)),
            initializeCodexHomePresent: Boolean(value.initialize && value.initialize.codexHome),
            accountUpdatedNotifications: state.accountUpdatedNotifications,
            accountUpdatedAuthModes: state.accountUpdatedAuthModes.slice(0, 5),
            accountUpdatedPlanTypes: state.accountUpdatedPlanTypes.slice(0, 5),
            accountUpdatedReasons: state.accountUpdatedReasons.slice(0, 5),
            accountUpdatedUnrecognizedShape: state.accountUpdatedUnrecognizedShape,
            protocolSequence: ['initialize', 'initialized', 'account/read', 'account/usage/read', 'account/read:confirm']
          };
          resolve({
            initialize: value.initialize,
            account: value.account,
            usage: value.usage,
            accountConfirm: value.accountConfirm,
            metadata
          });
        });
      };

      const fail = (err) => finish(err);
      const succeed = (value) => finish(null, value);

      const writeMessage = (msg) => {
        if (!child.stdin || typeof child.stdin.write !== 'function') {
          throw new OfficialAccountError(ERROR_CATEGORIES.SPAWN_ERROR, 'Codex stdin unavailable');
        }
        child.stdin.write(`${JSON.stringify(msg)}\n`);
      };

      const handleLine = (line) => {
        if (!line || !line.trim()) return;
        let msg;
        try {
          msg = parseLosslessJson(line);
        } catch (_) {
          fail(new OfficialAccountError(ERROR_CATEGORIES.INVALID_JSON, 'Malformed JSON-RPC line from app-server'));
          return;
        }
        if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
          fail(new OfficialAccountError(ERROR_CATEGORIES.INVALID_JSON, 'JSON-RPC message must be an object'));
          return;
        }
        if (msg.id !== undefined && msg.id !== null && state.pending.has(msg.id)) {
          const entry = state.pending.get(msg.id);
          state.pending.delete(msg.id);
          if (entry.timer) clearTimeout(entry.timer);
          if (msg.error) {
            const category = classifyJsonRpcError(msg.error);
            const rpcCode = msg.error && Number.isInteger(msg.error.code) ? msg.error.code : null;
            entry.reject(new OfficialAccountError(category, 'App-server RPC error', { rpcCode }));
          } else if (!Object.prototype.hasOwnProperty.call(msg, 'result')) {
            entry.reject(new OfficialAccountError(ERROR_CATEGORIES.SCHEMA_MISMATCH, 'RPC response missing result'));
          } else {
            entry.resolve(msg.result);
          }
          return;
        }
        // Server notification: account/updated indicates external account/session change.
        if (typeof msg.method === 'string' && (msg.id === undefined || msg.id === null)) {
          if (msg.method === 'account/updated') {
            state.accountUpdatedNotifications += 1;
            const params = msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params) ? msg.params : {};
            const allowedKeys = new Set(['authMode', 'planType', 'reason']);
            for (const key of Object.keys(params)) {
              if (!allowedKeys.has(key)) state.accountUpdatedUnrecognizedShape = true;
            }
            if (Object.prototype.hasOwnProperty.call(params, 'authMode')) {
              state.accountUpdatedAuthModes.push(typeof params.authMode === 'string' ? params.authMode.slice(0, 32) : null);
            }
            if (Object.prototype.hasOwnProperty.call(params, 'planType')) {
              state.accountUpdatedPlanTypes.push(typeof params.planType === 'string' ? params.planType.slice(0, 32) : null);
            }
            if (Object.prototype.hasOwnProperty.call(params, 'reason')) {
              state.accountUpdatedReasons.push(typeof params.reason === 'string' ? params.reason.slice(0, 64) : null);
            }
          }
          return;
        }
        // Server-initiated request: refuse safely, never execute side effects.
        if (msg.id !== undefined && msg.id !== null && typeof msg.method === 'string') {
          state.serverRequestsIgnored += 1;
          try {
            writeMessage({
              id: msg.id,
              error: { code: -32601, message: 'client does not implement this request' }
            });
          } catch (_) {}
        }
      };

      const request = (id, method, params, timeoutMs) => new Promise((resolveReq, rejectReq) => {
        const timer = setTimeout(() => {
          if (state.pending.has(id)) state.pending.delete(id);
          const err = new OfficialAccountError(ERROR_CATEGORIES.TIMEOUT, `Timed out waiting for ${method}`);
          rejectReq(err);
          fail(err);
        }, timeoutMs);
        // Keep the request/total timeout timers ref'ed while the read is in flight:
        // an unresolved read must never let the event loop drain and abandon its promise.
        state.pending.set(id, { resolve: resolveReq, reject: rejectReq, timer, method });
        try {
          const msg = params === undefined ? { id, method } : { id, method, params };
          writeMessage(msg);
        } catch (err) {
          state.pending.delete(id);
          clearTimeout(timer);
          const wrapped = err instanceof OfficialAccountError
            ? err
            : new OfficialAccountError(ERROR_CATEGORIES.SPAWN_ERROR, 'Failed to write to app-server');
          rejectReq(wrapped);
          fail(wrapped);
        }
      });

      if (signal) {
        state.abortHandler = () => {
          fail(new OfficialAccountError(ERROR_CATEGORIES.CANCELLED, 'Operation cancelled'));
        };
        try { signal.addEventListener('abort', state.abortHandler, { once: true }); } catch (_) {}
      }

      state.totalTimer = setTimeout(() => {
        fail(new OfficialAccountError(ERROR_CATEGORIES.TIMEOUT, 'Operation exceeded total timeout'));
      }, this.totalTimeoutMs);
      // Ref'ed while the read is active; cleared in cleanup() on settle/failure.

      if (child.stdout && typeof child.stdout.on === 'function') {
        child.stdout.on('data', (chunk) => {
          if (state.settled) return;
          state.stdoutBuf += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
          if (state.stdoutBuf.length > this.maxResponseBytes && state.stdoutBuf.indexOf('\n') < 0) {
            fail(new OfficialAccountError(ERROR_CATEGORIES.RESPONSE_TOO_LARGE, 'App-server response exceeded size limit'));
            return;
          }
          let idx;
          while ((idx = state.stdoutBuf.indexOf('\n')) >= 0 && !state.settled) {
            const line = state.stdoutBuf.slice(0, idx).replace(/\r$/, '');
            state.stdoutBuf = state.stdoutBuf.slice(idx + 1);
            if (line.length > this.maxResponseBytes) {
              fail(new OfficialAccountError(ERROR_CATEGORIES.RESPONSE_TOO_LARGE, 'App-server line exceeded size limit'));
              return;
            }
            handleLine(line);
          }
        });
      }
      if (child.stderr && typeof child.stderr.on === 'function') {
        child.stderr.on('data', (chunk) => {
          state.stderrBytes += Buffer.byteLength(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        });
      }
      if (typeof child.on === 'function') {
        child.on('error', (err) => {
          const category = err && err.code === 'ENOENT'
            ? ERROR_CATEGORIES.CODEX_NOT_FOUND
            : ERROR_CATEGORIES.SPAWN_ERROR;
          fail(new OfficialAccountError(category, 'Codex app-server process error', {
            code: err && err.code ? String(err.code) : null
          }));
        });
        child.on('exit', (code, signal) => {
          state.exited = true;
          state.exitInfo = { code, signal };
          if (!state.settled) {
            fail(new OfficialAccountError(ERROR_CATEGORIES.PROCESS_EXIT, 'Codex app-server exited before completing', {
              exitCode: code,
              exitSignal: signal
            }));
          }
        });
      }

      (async () => {
        try {
          const init = await request(
            REQUEST_IDS.initialize,
            'initialize',
            { clientInfo: this.clientInfo },
            this.requestTimeoutMs
          );
          if (state.settled) return;
          if (!init || typeof init !== 'object' || Array.isArray(init)) {
            throw new OfficialAccountError(ERROR_CATEGORIES.INITIALIZE_FAILED, 'initialize result malformed');
          }
          writeMessage({ method: 'initialized', params: {} });

          // account/read is read-only: refreshToken=false means do not request refresh.
          const account = await request(
            REQUEST_IDS.accountRead,
            'account/read',
            { refreshToken: false },
            this.requestTimeoutMs
          );
          if (state.settled) return;

          // account-wide daily activity; no threadId parameter by design.
          const usage = await request(
            REQUEST_IDS.accountUsageRead,
            'account/usage/read',
            undefined,
            this.usageTimeoutMs
          );
          if (state.settled) return;

          // Post-read identity confirmation. If an external switch happened
          // between account/read and account/usage/read this read will observe
          // a changed identity; the adapter refuses to attribute usage.
          const accountConfirm = await request(
            REQUEST_IDS.accountReadConfirm,
            'account/read',
            { refreshToken: false },
            this.requestTimeoutMs
          );
          if (state.settled) return;

          succeed({
            initialize: init,
            account,
            usage,
            accountConfirm,
            executableKind: this.executableKind || null,
            clientVersion: this.clientVersion || null
          });
        } catch (err) {
          if (state.settled) return;
          const wrapped = err instanceof OfficialAccountError
            ? err
            : new OfficialAccountError(ERROR_CATEGORIES.UNKNOWN, 'App-server call failed');
          fail(wrapped);
        }
      })();
    });
  }
}

module.exports = {
  AppServerClient,
  CLIENT_INFO,
  REQUEST_IDS
};