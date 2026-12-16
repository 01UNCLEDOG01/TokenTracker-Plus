'use strict';

const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  extractIdentity,
  extractUsage
} = require('../../src/lib/official-account/whitelist');

function makeTempDir(prefix = 'tt-oai-w05-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmTempDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
}

function syntheticAccountRead({
  chatgptAccountId = 'acct_synthetic_alpha',
  backendOrigin = 'https://chatgpt.com/backend-api',
  planType = 'plus',
  userId,
  routingTopLevel = true,
  accountType = 'chatgpt',
  requiresOpenaiAuth = true,
  accountNull = false
} = {}) {
  if (accountNull) {
    return { account: null, requiresOpenaiAuth: true, workspaceRouting: null };
  }
  const account = {
    type: accountType,
    email: accountType === 'chatgpt' ? 'synthetic@example.invalid' : undefined,
    planType: accountType === 'chatgpt' ? planType : undefined
  };
  if (accountType !== 'chatgpt') {
    delete account.email;
    delete account.planType;
  }
  if (userId) account.userId = userId;
  const routing = {
    chatgptAccountId,
    backendOrigin,
    accountRoutingOverride: 'NO_CONSTRAINT'
  };
  if (routingTopLevel) {
    return { account, requiresOpenaiAuth, workspaceRouting: routing };
  }
  return { account: { ...account, workspaceRouting: routing }, requiresOpenaiAuth };
}

function syntheticUsage({
  dates = [
    ['2026-01-01', 1000],
    ['2026-01-02', 2500]
  ],
  bucketsState = 'observed',
  summaryOverrides = {},
  omitSummaryFields = [],
  summaryBase = null
} = {}) {
  let dailyUsageBuckets;
  if (bucketsState === 'observed') {
    dailyUsageBuckets = dates.map(([startDate, tokens]) => ({
      startDate,
      tokens: typeof tokens === 'bigint' ? tokens : BigInt(tokens)
    }));
  } else if (bucketsState === 'null') {
    dailyUsageBuckets = null;
  } else if (bucketsState === 'missing') {
    dailyUsageBuckets = undefined;
  }
  let sum = 0n;
  let max = 0n;
  if (Array.isArray(dailyUsageBuckets)) {
    for (const b of dailyUsageBuckets) {
      sum += b.tokens;
      if (b.tokens > max) max = b.tokens;
    }
  }
  const summary = summaryBase ? { ...summaryBase } : {
    lifetimeTokens: sum > 0n ? sum : 0n,
    peakDailyTokens: max,
    longestRunningTurnSec: 3600n,
    currentStreakDays: Array.isArray(dailyUsageBuckets) && dailyUsageBuckets.length ? BigInt(dailyUsageBuckets.length) : 0n,
    longestStreakDays: 5n
  };
  for (const [k, v] of Object.entries(summaryOverrides)) summary[k] = v;
  for (const k of omitSummaryFields) delete summary[k];
  const out = { summary };
  if (dailyUsageBuckets !== undefined) out.dailyUsageBuckets = dailyUsageBuckets;
  return out;
}

function syntheticIdentity(options = {}) {
  return extractIdentity(syntheticAccountRead(options));
}

function syntheticUsageNormalized(options = {}) {
  return extractUsage(syntheticUsage(options));
}

function ledgerInput({
  identityOptions = {},
  usageOptions = {},
  capturedAt = '2026-01-02T00:00:00.000Z',
  receivedAt = '2026-01-02T00:00:10.000Z',
  now = receivedAt,
  client = { kind: 'npm-cli', version: '0.0.0-test' }
} = {}) {
  return {
    identity: syntheticIdentity(identityOptions),
    usage: syntheticUsageNormalized(usageOptions),
    client,
    capturedAt,
    receivedAt,
    now
  };
}

class FakeChild extends EventEmitter {
  constructor(behavior, pid = 4242) {
    super();
    this.behavior = behavior;
    this.pid = pid;
    this.exitCode = null;
    this.signalCode = null;
    this.killed = false;
    this.killCalls = [];
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    const self = this;
    this.stdin = {
      write(chunk) {
        const line = String(chunk).trim();
        if (!line) return true;
        let msg;
        try { msg = JSON.parse(line); } catch (_) { return true; }
        behavior.onWrite(msg, self);
        return true;
      },
      end() {
        self.stdinEnded = true;
      }
    };
  }

  emitJson(obj) {
    const toWire = (value) => {
      if (typeof value === 'bigint') return Number(value);
      if (Array.isArray(value)) return value.map(toWire);
      if (value && typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value)) {
          if (v !== undefined) out[k] = toWire(v);
        }
        return out;
      }
      return value;
    };
    const wire = JSON.stringify(toWire(obj));
    queueMicrotask(() => {
      if (this.exitCode !== null) return;
      this.stdout.emit('data', Buffer.from(`${wire}\n`, 'utf8'));
    });
  }

  emitRaw(text) {
    queueMicrotask(() => {
      if (this.exitCode !== null) return;
      this.stdout.emit('data', Buffer.from(text, 'utf8'));
    });
  }

  emitStderr(text) {
    queueMicrotask(() => {
      this.stderr.emit('data', Buffer.from(text, 'utf8'));
    });
  }

  triggerExit(code = 0, signal = null) {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
  }

  kill(signal) {
    this.killCalls.push(signal || 'SIGTERM');
    this.killed = true;
    queueMicrotask(() => this.triggerExit(0, signal || 'SIGTERM'));
    return true;
  }
}

/**
 * Fake app-server behavior controlled per test. Defaults to a valid protocol
 * exchange with synthetic data.
 */
function createFakeSpawn(options = {}) {
  const state = {
    children: [],
    spawnCalls: [],
    requests: [],
    initializedNotificationCount: 0
  };
  const spawnImpl = (executable, args, spawnOptions) => {
    state.spawnCalls.push({ executable, args, spawnOptions });
    const child = new FakeChild({
      onWrite(msg, ch) {
        state.requests.push(msg);
        if (msg.method === 'initialized') {
          state.initializedNotificationCount += 1;
          if (options.onInitialized) options.onInitialized(msg, ch, state);
          return;
        }
        if (options.onRequest) {
          const handled = options.onRequest(msg, ch, state);
          if (handled === true) return;
        }
        if (msg.id === 1 && msg.method === 'initialize') {
          if (options.initializeError) {
            ch.emitJson({ id: 1, error: options.initializeError });
          } else {
            ch.emitJson({
              id: 1,
              result: options.initializeResult || {
                userAgent: 'codex-test/0.0.0-test',
                codexHome: '/fake/codex-home',
                platformFamily: 'unix',
                platformOs: 'linux'
              }
            });
          }
          return;
        }
        if (msg.id === 2 && msg.method === 'account/read') {
          if (options.accountError) {
            ch.emitJson({ id: 2, error: options.accountError });
          } else if (options.accountRawLine) {
            ch.emitRaw(options.accountRawLine);
          } else {
            ch.emitJson({ id: 2, result: options.accountResponse || syntheticAccountRead() });
          }
          return;
        }
        if (msg.id === 7 && msg.method === 'account/usage/read') {
          if (options.usageError) {
            ch.emitJson({ id: 7, error: options.usageError });
          } else if (options.usageRawLine) {
            ch.emitRaw(options.usageRawLine);
          } else if (options.triggerExitOnUsage) {
            ch.triggerExit(1, null);
          } else if (!options.noUsageResponse) {
            const delay = options.usageDelayMs || 0;
            if (delay > 0) {
              setTimeout(() => {
                if (!ch.killed) ch.emitJson({ id: 7, result: options.usageResponse || syntheticUsage() });
              }, delay);
            } else {
              ch.emitJson({ id: 7, result: options.usageResponse || syntheticUsage() });
            }
          }
          return;
        }
        if (msg.id === 8 && msg.method === 'account/read') {
          if (options.accountConfirmError) {
            ch.emitJson({ id: 8, error: options.accountConfirmError });
          } else if (options.accountConfirmRawLine) {
            ch.emitRaw(options.accountConfirmRawLine);
          } else {
            ch.emitJson({
              id: 8,
              result: options.accountConfirmResponse || options.accountResponse || syntheticAccountRead()
            });
          }
          return;
        }
      }
    }, 5000 + state.children.length);
    state.children.push(child);
    if (options.onSpawn) options.onSpawn(child, state);
    return child;
  };
  return { spawnImpl, state };
}

module.exports = {
  makeTempDir,
  rmTempDir,
  syntheticAccountRead,
  syntheticUsage,
  syntheticIdentity,
  syntheticUsageNormalized,
  ledgerInput,
  FakeChild,
  createFakeSpawn
};