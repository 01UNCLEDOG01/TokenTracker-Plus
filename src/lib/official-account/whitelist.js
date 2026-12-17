'use strict';

const crypto = require('crypto');
const { OfficialAccountError, ERROR_CATEGORIES } = require('./errors');
const { canonicalStringify } = require('./lossless-json');

const PROTOCOL_VERSION = 'codex-app-server-stdio-account-usage/v1';
const SNAPSHOT_SCHEMA_VERSION = 'official-account-usage/v2';
const SUMMARY_FIELDS = Object.freeze([
  'lifetimeTokens',
  'peakDailyTokens',
  'longestRunningTurnSec',
  'currentStreakDays',
  'longestStreakDays'
]);

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function aliasFor(purpose, rawValue, length = 12) {
  if (typeof rawValue !== 'string' || rawValue.length === 0) return null;
  return sha256Hex(`${purpose}\u0000${rawValue}`).slice(0, length);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseOriginHost(origin) {
  if (typeof origin !== 'string' || origin.length === 0) return null;
  try {
    const url = new URL(origin);
    if (!url.host) return null;
    return url.host.toLowerCase();
  } catch (_) {
    return null;
  }
}

/**
 * Validate/normalize account/read without retaining email, raw account IDs,
 * workspace names or any authentication material.
 */
function extractIdentity(accountReadResponse) {
  if (!isPlainObject(accountReadResponse)) {
    throw new OfficialAccountError(ERROR_CATEGORIES.SCHEMA_MISMATCH, 'account/read response is not an object');
  }
  if (typeof accountReadResponse.requiresOpenaiAuth !== 'boolean') {
    throw new OfficialAccountError(ERROR_CATEGORIES.SCHEMA_MISMATCH, 'account/read requiresOpenaiAuth missing');
  }
  const account = accountReadResponse.account;
  if (account === null || account === undefined) {
    throw new OfficialAccountError(ERROR_CATEGORIES.AUTH_REQUIRED, 'No signed-in ChatGPT account');
  }
  if (!isPlainObject(account) || typeof account.type !== 'string') {
    throw new OfficialAccountError(ERROR_CATEGORIES.SCHEMA_MISMATCH, 'account/read account is malformed');
  }
  if (account.type === 'apiKey') {
    throw new OfficialAccountError(ERROR_CATEGORIES.API_KEY_ACCOUNT, 'API key authentication is not a ChatGPT subscription account');
  }
  if (account.type !== 'chatgpt') {
    throw new OfficialAccountError(ERROR_CATEGORIES.AUTH_REQUIRED, 'Non-ChatGPT account type is unsupported');
  }

  const routing = isPlainObject(accountReadResponse.workspaceRouting)
    ? accountReadResponse.workspaceRouting
    : isPlainObject(account.workspaceRouting)
      ? account.workspaceRouting
      : null;
  const chatgptAccountId = routing && typeof routing.chatgptAccountId === 'string' && routing.chatgptAccountId.length > 0
    ? routing.chatgptAccountId
    : null;
  const backendOrigin = routing && typeof routing.backendOrigin === 'string' && routing.backendOrigin.length > 0
    ? routing.backendOrigin
    : null;
  const originHost = parseOriginHost(backendOrigin);
  const override = routing && typeof routing.accountRoutingOverride === 'string'
    ? routing.accountRoutingOverride
    : null;

  // R01: The official protocol exposes workspaceRouting.chatgptAccountId and
  // backendOrigin, but does not prove whether chatgptAccountId is unique per
  // member, per workspace, or per ChatGPT account. account.userId is not part of
  // the documented contract and is intentionally ignored for identity.
  // Therefore observed hashes are kept for local display/isolation only and
  // mergeEligible is ALWAYS false until a verified identity contract exists.
  const workspaceAlias = aliasFor('workspace', chatgptAccountId, 12);
  const accountAlias = aliasFor('account', chatgptAccountId, 12);
  const backendOriginHash = aliasFor('backend-origin', originHost || backendOrigin, 12);
  const observedScopeHash = workspaceAlias && backendOriginHash
    ? aliasFor('observed-scope', `${workspaceAlias}\u0000${backendOriginHash}`, 16)
    : null;

  const workspaceIdentityStable = false;
  const accountIdentityStable = false;
  const mergeEligible = false;
  const mergeBlockedReason = observedScopeHash
    ? 'workspace_or_member_identity_not_proven'
    : 'routing_identity_missing';

  return {
    accountType: account.type,
    planType: typeof account.planType === 'string' ? account.planType : null,
    requiresOpenaiAuth: accountReadResponse.requiresOpenaiAuth,
    accountAlias,
    accountIdentitySource: 'workspaceRouting.chatgptAccountId',
    accountIdentityStable,
    workspaceAlias,
    workspaceIdentitySource: 'workspaceRouting.chatgptAccountId',
    workspaceIdentityStable,
    // Never expose the observed hash as a verified cross-device scope key.
    workspaceScopeKey: null,
    observedScopeHash,
    backendOriginHash,
    accountRoutingOverride: override,
    identityStability: 'unverified',
    mergeEligible,
    mergeBlockedReason,
    // Non-identity metadata only. Never hashed as an identifier.
    displayPlan: typeof account.planType === 'string' ? account.planType : null
  };
}

function identityContextFingerprint(identity) {
  return canonicalStringify({
    accountType: identity.accountType,
    planType: identity.planType,
    requiresOpenaiAuth: identity.requiresOpenaiAuth,
    accountAlias: identity.accountAlias,
    accountIdentitySource: identity.accountIdentitySource,
    workspaceAlias: identity.workspaceAlias,
    workspaceIdentitySource: identity.workspaceIdentitySource,
    backendOriginHash: identity.backendOriginHash,
    observedScopeHash: identity.observedScopeHash
  });
}

function normalizeNonNegativeInteger(value, fieldName) {
  if (typeof value === 'bigint') {
    if (value < 0n) {
      throw new OfficialAccountError(ERROR_CATEGORIES.SCHEMA_MISMATCH, `${fieldName} must be non-negative`);
    }
    return value.toString();
  }
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0 || !Number.isSafeInteger(value)) {
      throw new OfficialAccountError(ERROR_CATEGORIES.SCHEMA_MISMATCH, `${fieldName} must be a safe non-negative integer`);
    }
    return String(value);
  }
  throw new OfficialAccountError(ERROR_CATEGORIES.SCHEMA_MISMATCH, `${fieldName} must be an integer`);
}

function dayNumber(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || '');
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const ms = Date.UTC(y, mo - 1, d);
  const dt = new Date(ms);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return Math.floor(ms / 86400000);
}

/**
 * Strictly preserve presence semantics: absent fields, explicit null, and
 * integer values (encoded as decimal strings) are distinct states.
 */
function extractUsage(rawUsage) {
  if (!isPlainObject(rawUsage)) {
    throw new OfficialAccountError(ERROR_CATEGORIES.SCHEMA_MISMATCH, 'account/usage/read response is not an object');
  }
  if (!isPlainObject(rawUsage.summary)) {
    throw new OfficialAccountError(ERROR_CATEGORIES.SCHEMA_MISMATCH, 'summary must be an object');
  }
  const rawSummary = rawUsage.summary;
  const summary = {};
  const summaryPresence = {};
  for (const field of SUMMARY_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(rawSummary, field)) {
      summary[field] = null;
      summaryPresence[field] = 'missing';
    } else if (rawSummary[field] === null) {
      summary[field] = null;
      summaryPresence[field] = 'null';
    } else {
      summary[field] = normalizeNonNegativeInteger(rawSummary[field], `summary.${field}`);
      summaryPresence[field] = 'value';
    }
  }

  let bucketsState;
  let buckets = [];
  if (!Object.prototype.hasOwnProperty.call(rawUsage, 'dailyUsageBuckets')) {
    bucketsState = 'missing';
  } else if (rawUsage.dailyUsageBuckets === null) {
    bucketsState = 'null';
  } else if (Array.isArray(rawUsage.dailyUsageBuckets)) {
    bucketsState = 'observed';
    const seen = new Set();
    for (let idx = 0; idx < rawUsage.dailyUsageBuckets.length; idx += 1) {
      const item = rawUsage.dailyUsageBuckets[idx];
      if (!isPlainObject(item)) {
        throw new OfficialAccountError(ERROR_CATEGORIES.SCHEMA_MISMATCH, `dailyUsageBuckets[${idx}] must be an object`);
      }
      if (typeof item.startDate !== 'string' || dayNumber(item.startDate) === null) {
        throw new OfficialAccountError(ERROR_CATEGORIES.SCHEMA_MISMATCH, `dailyUsageBuckets[${idx}].startDate is invalid`);
      }
      if (seen.has(item.startDate)) {
        throw new OfficialAccountError(ERROR_CATEGORIES.SCHEMA_MISMATCH, 'dailyUsageBuckets contains duplicate startDate');
      }
      seen.add(item.startDate);
      const tokens = normalizeNonNegativeInteger(item.tokens, `dailyUsageBuckets[${idx}].tokens`);
      buckets.push({ date: item.startDate, tokens });
    }
    buckets.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  } else {
    throw new OfficialAccountError(ERROR_CATEGORIES.SCHEMA_MISMATCH, 'dailyUsageBuckets must be array or null');
  }

  const coverage = computeCoverage(bucketsState, buckets);
  const consistency = computeConsistency(summary, summaryPresence, bucketsState, buckets);

  const missingSummaryFields = Object.keys(summaryPresence).filter((k) => summaryPresence[k] !== 'value');
  const hasBucketData = bucketsState === 'observed' && buckets.length > 0;
  const dataState = missingSummaryFields.length === SUMMARY_FIELDS.length && !hasBucketData
    ? 'empty_response'
    : missingSummaryFields.length > 0 || bucketsState !== 'observed'
      ? 'partial'
      : consistency.status === 'inconsistent'
        ? 'inconsistent'
        : 'complete';

  return {
    summary,
    summaryPresence,
    dailyBucketsState: bucketsState,
    dailyBuckets: buckets,
    coverage,
    consistency,
    dataState
  };
}

function computeCoverage(bucketsState, buckets) {
  if (bucketsState !== 'observed') {
    return {
      windowStart: null,
      windowEnd: null,
      bucketCount: 0,
      activeDayCount: 0,
      calendarSpanDays: null,
      missingDaysWithinWindow: null,
      historyWindowGuaranteed: false,
      semantics: bucketsState === 'null' ? 'buckets_null' : 'buckets_missing'
    };
  }
  if (buckets.length === 0) {
    return {
      windowStart: null,
      windowEnd: null,
      bucketCount: 0,
      activeDayCount: 0,
      calendarSpanDays: 0,
      missingDaysWithinWindow: null,
      historyWindowGuaranteed: false,
      semantics: 'observed_empty_array'
    };
  }
  let activeDayCount = 0;
  for (const b of buckets) {
    if (BigInt(b.tokens) > 0n) activeDayCount += 1;
  }
  const first = buckets[0].date;
  const last = buckets[buckets.length - 1].date;
  const span = dayNumber(last) - dayNumber(first) + 1;
  return {
    windowStart: first,
    windowEnd: last,
    bucketCount: buckets.length,
    activeDayCount,
    calendarSpanDays: span,
    missingDaysWithinWindow: span - buckets.length,
    historyWindowGuaranteed: false,
    semantics: 'observed_bucket_list_only'
  };
}

function computeConsistency(summary, summaryPresence, bucketsState, buckets) {
  const result = {
    lifetimeEqualsBucketSum: null,
    peakEqualsMaxBucket: null,
    trailingStreakDays: null,
    status: 'not_comparable'
  };
  if (bucketsState !== 'observed' || buckets.length === 0) {
    result.reason = 'no_observed_bucket_list';
    return result;
  }
  let sum = 0n;
  let max = 0n;
  for (const b of buckets) {
    const v = BigInt(b.tokens);
    sum += v;
    if (v > max) max = v;
  }
  if (summaryPresence.lifetimeTokens === 'value') {
    result.lifetimeEqualsBucketSum = BigInt(summary.lifetimeTokens) === sum;
  }
  if (summaryPresence.peakDailyTokens === 'value') {
    result.peakEqualsMaxBucket = BigInt(summary.peakDailyTokens) === max;
  }
  let trailing = 0;
  for (let idx = buckets.length - 1; idx >= 0; idx -= 1) {
    if (BigInt(buckets[idx].tokens) > 0n) trailing += 1;
    else break;
    if (idx > 0) {
      const prev = dayNumber(buckets[idx - 1].date);
      const cur = dayNumber(buckets[idx].date);
      if (cur - prev !== 1) break;
    }
  }
  result.trailingStreakDays = trailing;
  const comparableChecks = [];
  if (result.lifetimeEqualsBucketSum !== null) comparableChecks.push(result.lifetimeEqualsBucketSum);
  if (result.peakEqualsMaxBucket !== null) comparableChecks.push(result.peakEqualsMaxBucket);
  if (comparableChecks.length === 0) {
    result.status = 'not_comparable';
  } else {
    result.status = comparableChecks.every(Boolean) ? 'consistent' : 'inconsistent';
  }
  return result;
}

function contentHashOf(snapshotCore) {
  return sha256Hex(canonicalStringify(snapshotCore));
}

function buildSnapshotCore({ identity, usage }) {
  return {
    schema: SNAPSHOT_SCHEMA_VERSION,
    source: 'openai-codex-app-server',
    protocol: PROTOCOL_VERSION,
    accountType: identity.accountType,
    planType: identity.planType,
    identity: {
      accountAlias: identity.accountAlias,
      accountIdentitySource: identity.accountIdentitySource,
      accountIdentityStable: identity.accountIdentityStable,
      workspaceAlias: identity.workspaceAlias,
      workspaceIdentitySource: identity.workspaceIdentitySource,
      workspaceIdentityStable: identity.workspaceIdentityStable,
      workspaceScopeKey: identity.workspaceScopeKey,
      observedScopeHash: identity.observedScopeHash,
      backendOriginHash: identity.backendOriginHash,
      identityStability: identity.identityStability,
      mergeEligible: identity.mergeEligible,
      mergeBlockedReason: identity.mergeBlockedReason
    },
    officialTimezoneStatus: 'unknown',
    summary: usage.summary,
    summaryPresence: usage.summaryPresence,
    dailyBucketsState: usage.dailyBucketsState,
    dailyBuckets: usage.dailyBuckets,
    coverage: usage.coverage,
    consistency: usage.consistency,
    dataState: usage.dataState
  };
}

module.exports = {
  PROTOCOL_VERSION,
  SNAPSHOT_SCHEMA_VERSION,
  SUMMARY_FIELDS,
  sha256Hex,
  aliasFor,
  extractIdentity,
  identityContextFingerprint,
  extractUsage,
  computeCoverage,
  computeConsistency,
  dayNumber,
  contentHashOf,
  buildSnapshotCore
};