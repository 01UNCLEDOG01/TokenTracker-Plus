'use strict';

const { ERROR_CATEGORIES, isOfficialAccountError } = require('./errors');

const RETRYABLE_CATEGORIES = new Set([
  ERROR_CATEGORIES.TIMEOUT,
  ERROR_CATEGORIES.PROCESS_EXIT,
  ERROR_CATEGORIES.RATE_LIMITED
]);

function categoryOfError(err) {
  if (isOfficialAccountError(err)) return err.category;
  return ERROR_CATEGORIES.UNKNOWN;
}

function isRetryable(err) {
  return RETRYABLE_CATEGORIES.has(categoryOfError(err));
}

function computeBackoff(attempt, options = {}) {
  const baseMs = options.baseMs ?? 500;
  const capMs = options.capMs ?? 10000;
  const jitter = typeof options.jitter === 'function' ? options.jitter() : 0;
  const exp = Math.min(capMs, baseMs * Math.pow(2, Math.max(0, attempt - 1)));
  return Math.min(capMs, Math.round(exp * (1 + Math.max(0, Math.min(1, jitter)) * 0.2)));
}

function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(Object.assign(new Error('cancelled'), { category: ERROR_CATEGORIES.CANCELLED }));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('cancelled'), { category: ERROR_CATEGORIES.CANCELLED }));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function runWithRetry(task, options = {}) {
  const maxAttempts = options.maxAttempts ?? 3;
  const sleep = options.sleep || defaultSleep;
  const signal = options.signal;
  const onAttempt = options.onAttempt || (() => {});
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (signal && signal.aborted) {
      const err = new Error('Operation cancelled');
      err.category = ERROR_CATEGORIES.CANCELLED;
      throw err;
    }
    try {
      const value = await task(attempt);
      return value;
    } catch (err) {
      lastErr = err;
      const retryable = isRetryable(err);
      onAttempt({ attempt, maxAttempts, category: categoryOfError(err), retryable });
      if (!retryable || attempt >= maxAttempts) throw err;
      const delayMs = computeBackoff(attempt, options);
      await sleep(delayMs, signal);
    }
  }
  throw lastErr;
}

module.exports = {
  RETRYABLE_CATEGORIES,
  isRetryable,
  computeBackoff,
  defaultSleep,
  runWithRetry
};