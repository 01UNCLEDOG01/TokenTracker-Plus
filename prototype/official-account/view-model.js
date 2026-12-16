'use strict';

const { dayNumber, SUMMARY_FIELDS, PROTOCOL_VERSION } = require('../../src/lib/official-account/whitelist');

function formatInteger(value) {
  if (value === null || value === undefined) return '—';
  try {
    const big = BigInt(value);
    const negative = big < 0n;
    const digits = (negative ? -big : big).toString();
    const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return negative ? `-${grouped}` : grouped;
  } catch (_) {
    return '—';
  }
}

function formatDurationSeconds(value) {
  if (value === null || value === undefined) return '—';
  let sec;
  try { sec = Number(BigInt(value)); } catch (_) { return '—'; }
  if (!Number.isFinite(sec) || sec < 0) return '—';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h} 小时 ${m} 分`;
  if (m > 0) return `${m} 分 ${s} 秒`;
  return `${s} 秒`;
}

function formatDays(value) {
  if (value === null || value === undefined) return '—';
  return `${String(value)} 天`;
}

function formatPlanLabel(planType) {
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
    edu: 'Edu',
    unknown: '未知套餐'
  };
  return map[planType] || (planType ? String(planType) : '未知套餐');
}

function summarizePresence(presence) {
  const out = {};
  for (const field of SUMMARY_FIELDS) {
    const state = presence ? presence[field] : 'missing';
    out[field] = state === 'value' ? 'observed' : state === 'null' ? 'null' : 'missing';
  }
  return out;
}

function computeTrendRatio(tokens, maxTokens) {
  if (maxTokens === null || maxTokens === 0n) return 0;
  const v = BigInt(tokens);
  // Integer ratio scaled to 0..10000 to avoid floating point loss on huge ints.
  return Number((v * 10000n) / maxTokens) / 10000;
}

function buildReconcileState({ snapshot, stale, pendingRevision, lastErrorCategory, head }) {
  if (lastErrorCategory) return { code: 'sync_error', label: '最近同步失败，显示上次成功快照' };
  if (head && head.unresolved_conflict) return { code: 'conflict_unresolved', label: '同日采集冲突，待人工确认' };
  if (pendingRevision) return { code: 'pending_revision_confirmation', label: '官方修订待二次确认' };
  if (stale) return { code: 'stale', label: '快照已过期' };
  if (snapshot.data_state !== 'complete') return { code: 'partial', label: '数据不完整' };
  return { code: 'current_independent', label: '当前快照有效（独立官方来源）' };
}

/**
 * Convert a ledger view into a strictly sanitized UI view model. It never
 * fabricates hourly data, model/device/project splits, zero rows for missing
 * dates, or Business data.
 */
function buildView(ledgerView, options = {}) {
  if (!ledgerView || !ledgerView.snapshot || !ledgerView.head) return null;
  const { snapshot, head, stale, pendingRevision, lastErrorCategory } = ledgerView;
  const planLabel = formatPlanLabel(snapshot.plan_type);
  const daily = (snapshot.daily_buckets || []).map((b) => {
    const isZero = BigInt(b.tokens) === 0n;
    return {
      date: b.date,
      tokens: b.tokens,
      tokensFormatted: formatInteger(b.tokens),
      kind: isZero ? 'explicit_zero' : 'observed_value',
      label: isZero ? '官方返回 0' : null
    };
  });
  let maxTokens = 0n;
  for (const b of snapshot.daily_buckets || []) {
    const v = BigInt(b.tokens);
    if (v > maxTokens) maxTokens = v;
  }
  const trend = daily.map((d) => ({
    date: d.date,
    tokens: d.tokens,
    kind: d.kind,
    ratio: computeTrendRatio(d.tokens, maxTokens),
    isZero: d.kind === 'explicit_zero'
  }));
  const latestDay = daily.length > 0 ? daily[daily.length - 1] : null;
  const targetDate = options.highlightDate || '2026-12-14';
  const highlightedDay = daily.find((d) => d.date === targetDate) || null;
  const summary = snapshot.summary || {};
  const summaryPresence = summarizePresence(snapshot.summary_presence);

  const displayName = planLabel === 'Business' ? 'Business 工作空间' : `${planLabel} 个人工作空间`;

  return {
    schemaVersion: snapshot.schema_version,
    source: {
      id: snapshot.source,
      label: 'OpenAI 官方 Codex App Server',
      protocolVersion: snapshot.protocol_version || PROTOCOL_VERSION,
      method: 'account/usage/read',
      readOnly: true
    },
    account: {
      accountAlias: snapshot.identity ? snapshot.identity.account_alias || snapshot.identity.accountAlias || null : null,
      workspaceAlias: snapshot.identity ? snapshot.identity.workspace_alias || snapshot.identity.workspaceAlias || null : null,
      workspaceScopeKey: snapshot.identity ? snapshot.identity.workspace_scope_key || snapshot.identity.workspaceScopeKey || null : null,
      planType: snapshot.plan_type,
      planLabel,
      accountType: snapshot.account_type,
      displayName,
      identityStability: snapshot.identity ? snapshot.identity.identityStability || snapshot.identity.identity_stability : null
    },
    time: {
      capturedAt: snapshot.captured_at,
      receivedAt: snapshot.received_at,
      lastSuccessAt: head.last_success_at,
      lastAttemptAt: ledgerView.lastAttemptAt,
      stale: Boolean(stale),
      staleThresholdMs: ledgerView.staleThresholdMs,
      officialDateLabelTimezone: snapshot.official_timezone_status || 'unknown'
    },
    status: {
      trustState: snapshot.trust_state,
      dataState: snapshot.data_state,
      stale: Boolean(stale),
      lastErrorCategory: lastErrorCategory || null,
      pendingRevision: pendingRevision
        ? { snapshotId: pendingRevision.snapshot_id, kind: pendingRevision.kind, firstSeenAt: pendingRevision.first_seen_at }
        : null,
      unresolvedConflict: head.unresolved_conflict || null,
      orderingCertainty: head.ordering_certainty || 'server_order_unknown',
      reconcile: buildReconcileState({ snapshot, stale, pendingRevision, lastErrorCategory, head })
    },
    summary: {
      lifetimeTokens: summary.lifetimeTokens ?? null,
      lifetimeTokensFormatted: formatInteger(summary.lifetimeTokens),
      peakDailyTokens: summary.peakDailyTokens ?? null,
      peakDailyTokensFormatted: formatInteger(summary.peakDailyTokens),
      longestRunningTurnSec: summary.longestRunningTurnSec ?? null,
      longestRunningTurnFormatted: formatDurationSeconds(summary.longestRunningTurnSec),
      currentStreakDays: summary.currentStreakDays ?? null,
      currentStreakFormatted: formatDays(summary.currentStreakDays),
      longestStreakDays: summary.longestStreakDays ?? null,
      longestStreakFormatted: formatDays(summary.longestStreakDays),
      presence: summaryPresence
    },
    daily,
    trend,
    latestDay,
    highlightedDay,
    highlightDate: targetDate,
    coverage: snapshot.coverage || {},
    consistency: snapshot.consistency || {},
    client: snapshot.client || {},
    snapshot: {
      id: snapshot.snapshot_id,
      contentHash: snapshot.content_hash,
      revisionCount: head.revision_count || 1,
      previousSnapshotId: head.previous_snapshot_id || null
    },
    policy: {
      independentFromCodexToolLedger: true,
      includedInHomeTotal: false,
      hourlyDataFabricated: false,
      attributionSplitFabricated: false,
      missingBucketTreatedAsZero: false,
      historyWindowGuaranteed: false,
      businessDataFabricated: false
    }
  };
}

function buildDashboardModel(ledgerViews, options = {}) {
  const views = (ledgerViews || []).map((v) => buildView(v, options)).filter(Boolean);
  const selected = views.find((v) => v.account.workspaceScopeKey === options.selectedWorkspaceKey) || views[0] || null;
  return {
    schemaVersion: 'official-account-prototype-ui/v1',
    generatedAt: options.generatedAt || new Date().toISOString(),
    workspaceCount: views.length,
    views,
    selectedWorkspaceKey: selected ? selected.account.workspaceScopeKey : null,
    hasBusinessWorkspace: views.some((v) => v.account.planType === 'business'),
    notes: {
      isolation: '独立官方账户账本，不接入生产 Dashboard 首页总量',
      timezone: '官方日桶使用官方日期标签；统计时区仍为 unknown，不视为北京时间',
      granularity: '官方仅提供日粒度，不拆分为小时、模型、设备、项目或会话'
    }
  };
}

module.exports = {
  formatInteger,
  formatDurationSeconds,
  formatDays,
  formatPlanLabel,
  summarizePresence,
  computeTrendRatio,
  buildView,
  buildDashboardModel
};