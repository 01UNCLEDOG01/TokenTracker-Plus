'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { OfficialAccountLedger } = require('../src/lib/official-account/ledger');
const {
  buildView,
  buildDashboardModel,
  formatInteger,
  formatDurationSeconds,
  computeTrendRatio
} = require('../prototype/official-account/view-model');
const { renderHtml, escapeHtml } = require('../prototype/official-account/render');
const {
  makeTempDir,
  rmTempDir,
  ledgerInput
} = require('./helpers/official-account-fixtures');

function makeLedgerView({ ledgerOptions = {}, appendOptions = {}, afterAppend } = {}) {
  const dir = makeTempDir();
  const ledger = new OfficialAccountLedger({ dataDir: dir, ...ledgerOptions });
  const result = ledger.appendSnapshot(ledgerInput(appendOptions));
  if (afterAppend) afterAppend(ledger, result);
  const scope = result.workspaceScopeKey || ledger.listWorkspaces()[0].workspace_scope_key;
  const view = ledger.getCurrentView(scope, {
    now: new Date('2026-01-03T00:00:00.000Z'),
    staleThresholdMs: 24 * 60 * 60 * 1000
  });
  return { dir, ledger, view, scope, result };
}

test('formatting helpers preserve exact integers and readable durations', () => {
  assert.equal(formatInteger('1234567890'), '1,234,567,890');
  assert.equal(formatInteger('9223372036854775807'), '9,223,372,036,854,775,807');
  assert.equal(formatInteger(null), '—');
  assert.equal(formatDurationSeconds('3725'), '1 小时 2 分');
  assert.equal(formatDurationSeconds('125'), '2 分 5 秒');
  assert.equal(formatDurationSeconds('9'), '9 秒');
  assert.equal(computeTrendRatio('2500', 5000n), 0.5);
  assert.equal(computeTrendRatio('9223372036854775807', 9223372036854775807n), 1);
});

test('view model maps ledger snapshot to required product fields and distinct zero/missing semantics', () => {
  const { dir, view } = makeLedgerView({
    appendOptions: {
      usageOptions: {
        dates: [['2026-12-13', 100], ['2026-12-14', 0], ['2026-12-15', 500]]
      }
    }
  });
  try {
    // Note: syntheticUsage summary matches buckets only if provided; override consistency-compatible values.
    assert.ok(view);
    const snapshot = view.snapshot;
    // Use a directly consistent fixture if synthetic default sum doesn't match this case: rebuild consistency check here.
    const vm = buildView({
      ...view,
      snapshot: {
        ...snapshot,
        summary: {
          lifetimeTokens: '600',
          peakDailyTokens: '500',
          longestRunningTurnSec: '3661',
          currentStreakDays: '2',
          longestStreakDays: '4'
        },
        summary_presence: {
          lifetimeTokens: 'value',
          peakDailyTokens: 'value',
          longestRunningTurnSec: 'value',
          currentStreakDays: 'value',
          longestStreakDays: 'value'
        }
      }
    }, { highlightDate: '2026-12-14' });
    assert.equal(vm.account.displayName, 'Plus 个人工作空间');
    assert.equal(vm.account.planLabel, 'Plus');
    assert.equal(vm.source.method, 'account/usage/read');
    assert.equal(vm.source.readOnly, true);
    assert.equal(vm.summary.lifetimeTokensFormatted, '600');
    assert.equal(vm.summary.peakDailyTokensFormatted, '500');
    assert.equal(vm.summary.longestRunningTurnFormatted, '1 小时 1 分');
    assert.equal(vm.summary.currentStreakFormatted, '2 天');
    assert.equal(vm.daily.length, 3);
    assert.equal(vm.daily[1].date, '2026-12-14');
    assert.equal(vm.daily[1].kind, 'explicit_zero');
    assert.equal(vm.daily[1].label, '官方返回 0');
    assert.equal(vm.daily[2].kind, 'observed_value');
    assert.equal(vm.highlightedDay.date, '2026-12-14');
    assert.equal(vm.latestDay.date, '2026-12-15');
    assert.equal(vm.coverage.missingDaysWithinWindow, 0);
    assert.equal(vm.policy.independentFromCodexToolLedger, true);
    assert.equal(vm.policy.includedInHomeTotal, false);
    assert.equal(vm.policy.hourlyDataFabricated, false);
    assert.equal(vm.policy.attributionSplitFabricated, false);
    assert.equal(vm.policy.missingBucketTreatedAsZero, false);
    assert.equal(vm.policy.historyWindowGuaranteed, false);
    assert.equal(vm.policy.businessDataFabricated, false);
    assert.equal(vm.status.reconcile.code, 'current_independent');
    const serialized = JSON.stringify(vm);
    assert.equal(serialized.includes('synthetic@example.invalid'), false);
    assert.equal(serialized.includes('acct_synthetic_alpha'), false);
  } finally {
    rmTempDir(dir);
  }
});

test('view model counts missing dates without inventing zero rows or hourly points', () => {
  const { dir, view } = makeLedgerView({
    appendOptions: {
      usageOptions: { dates: [['2026-01-01', 100], ['2026-01-03', 200]] }
    }
  });
  try {
    const vm = buildView(view, { now: new Date('2026-01-04T00:00:00Z') });
    assert.equal(vm.daily.length, 2);
    assert.equal(vm.daily.some((d) => d.date === '2026-01-02'), false);
    assert.equal(vm.coverage.missingDaysWithinWindow, 1);
    assert.equal(vm.trend.length, 2);
    assert.equal(vm.trend.some((p) => p.isZero), false);
    assert.equal(vm.policy.hourlyDataFabricated, false);
  } finally {
    rmTempDir(dir);
  }
});

test('rendered HTML contains required prototype sections, persistence hooks and isolation disclosures', () => {
  const { dir, view } = makeLedgerView({
    appendOptions: {
      usageOptions: {
        dates: [
          ['2026-12-13', 100],
          ['2026-12-14', 1000],
          ['2026-12-16', 500]
        ]
      }
    }
  });
  try {
    const vm = buildView(view, { highlightDate: '2026-12-14' });
    vm.summary.lifetimeTokensFormatted = '6,291,188,233';
    vm.summary.peakDailyTokensFormatted = '1,918,038,935';
    const model = buildDashboardModel([view], { highlightDate: '2026-12-14' });
    model.views[0].summary = vm.summary;
    const html = renderHtml(model);
    assert.match(html, /OpenAI 官方账户活动/);
    assert.match(html, /官方累计 Token/);
    assert.match(html, /官方单日峰值/);
    assert.match(html, /当前连续活跃/);
    assert.match(html, /官方每日 Token 趋势/);
    assert.match(html, /最近成功同步/);
    assert.match(html, /account\/usage\/read/);
    assert.match(html, /对账状态/);
    assert.match(html, /每日明细/);
    assert.match(html, /按需展开/);
    assert.match(html, /缺失 1 天：缺失桶不会转换为 0/);
    assert.match(html, /不接入生产 Dashboard 首页总量/);
    assert.match(html, /Business 工作空间尚未真实验证时，不会伪造或合并 Business 数据/);
    assert.match(html, /localStorage\.getItem\(STORAGE_KEY\)/);
    assert.match(html, /tt\.officialPrototype\.v1/);
    assert.match(html, /data-persist-id=/);
    assert.match(html, /data-workspace-section=/);
    // Missing date 2026-12-15 must not appear as a fabricated table row or bar.
    assert.equal(html.includes('data-date="2026-12-15"'), false);
    assert.equal(html.includes('<td class="mono">2026-12-15</td>'), false);
    // Business label must not be rendered as a real workspace unless present in data.
    assert.equal(html.includes('data-workspace-section="business'), false);
    assert.match(html, /<svg class="trend-svg"/);
    assert.match(html, /data-date="2026-12-14"/);
    assert.match(html, /6,291,188,233/);
  } finally {
    rmTempDir(dir);
  }
});

test('HTML escapes untrusted strings and never injects script or raw identity', () => {
  assert.equal(escapeHtml('<script>alert("x")</script>&'), '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;');
  const { dir, view } = makeLedgerView();
  try {
    const crafted = {
      ...view,
      snapshot: {
        ...view.snapshot,
        plan_type: '<img src=x onerror=alert(1)>',
        identity: {
          ...view.snapshot.identity,
          workspace_alias: '"><script>alert(2)</script>'
        }
      }
    };
    const vm = buildView(crafted);
    assert.ok(vm);
    const html = renderHtml(buildDashboardModel([crafted]));
    assert.equal(html.includes('<img src=x onerror=alert(1)>'), false);
    assert.equal(html.includes('<script>alert(2)</script>'), false);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.equal(html.includes('synthetic@example.invalid'), false);
    assert.equal(html.includes('acct_synthetic_alpha'), false);
  } finally {
    rmTempDir(dir);
  }
});

test('empty state never fabricates sample data or Business values', () => {
  const model = buildDashboardModel([], { generatedAt: '2026-01-01T00:00:00.000Z' });
  model.lastErrorCategory = 'codex_not_found';
  const html = renderHtml(model);
  assert.match(html, /隔离原型尚未取得可展示的官方账户快照/);
  assert.match(html, /未伪造示例数据/);
  assert.match(html, /codex_not_found/);
  assert.equal(html.includes('6,291,188,233'), false);
  assert.equal(html.includes('Business 工作空间 ·'), false);
  assert.equal(html.includes('data-workspace-section='), false);
});

test('null summary values and null buckets render placeholders instead of zero', () => {
  const { dir, view } = makeLedgerView();
  try {
    const displayView = {
      ...view,
      snapshot: {
        ...view.snapshot,
        data_state: 'partial',
        trust_state: 'partial',
        summary: {
          lifetimeTokens: null,
          peakDailyTokens: null,
          longestRunningTurnSec: null,
          currentStreakDays: null,
          longestStreakDays: null
        },
        summary_presence: {
          lifetimeTokens: 'null',
          peakDailyTokens: 'null',
          longestRunningTurnSec: 'null',
          currentStreakDays: 'null',
          longestStreakDays: 'null'
        },
        daily_buckets_state: 'null',
        daily_buckets: [],
        coverage: {
          ...view.snapshot.coverage,
          semantics: 'buckets_null',
          windowStart: null,
          windowEnd: null,
          bucketCount: 0,
          activeDayCount: 0,
          missingDaysWithinWindow: null,
          historyWindowGuaranteed: false
        }
      }
    };
    const vm = buildView(displayView);
    assert.equal(vm.summary.lifetimeTokens, null);
    assert.equal(vm.summary.lifetimeTokensFormatted, '—');
    assert.equal(vm.summary.currentStreakDays, null);
    assert.equal(vm.summary.currentStreakFormatted, '—');
    const html = renderHtml(buildDashboardModel([displayView]));
    assert.match(html, /官方未返回可用的日桶（buckets_null）/);
    assert.match(html, /null（未返回数值）/);
    assert.match(html, />—</);
    assert.equal(/官方累计 Token<\/span>\s*<span[^>]*>0</.test(html), false);
  } finally {
    rmTempDir(dir);
  }
});

test('stale, error and pending revision states surface non-destructive banners and reconcile status', () => {
  const { dir, ledger, view, scope } = makeLedgerView({ appendOptions: {} });
  try {
    const pendingDir = makeTempDir();
    const ledger2 = new OfficialAccountLedger({ dataDir: pendingDir });
    const pendingFirst = ledger2.appendSnapshot(ledgerInput({ capturedAt: '2026-01-02T00:00:00.000Z', receivedAt: '2026-01-02T00:00:10.000Z' }));
    const pendingScope = pendingFirst.workspaceScopeKey;
    ledger2.appendSnapshot(ledgerInput({
      usageOptions: { dates: [['2026-01-01', 500], ['2026-01-02', 1000]] },
      capturedAt: '2026-01-03T00:00:00.000Z',
      receivedAt: '2026-01-03T00:00:10.000Z'
    }));
    const pendingView = ledger2.getCurrentView(pendingScope, { now: new Date('2026-01-03T01:00:00Z') });
    const pendingVm = buildView(pendingView);
    assert.equal(pendingVm.status.pendingRevision.kind, 'downward_revision');
    assert.equal(pendingVm.status.reconcile.code, 'pending_revision_confirmation');
    let html = renderHtml(buildDashboardModel([pendingView]));
    assert.match(html, /官方修订待二次确认/);
    assert.match(html, /第二次一致观测后才更新当前快照/);
    rmTempDir(pendingDir);

    ledger.markAttempt({ ok: false, errorCategory: 'timeout', at: new Date('2026-01-04T00:00:00Z') });
    const staleView = ledger.getCurrentView(scope, { now: new Date('2026-01-04T00:00:00Z'), staleThresholdMs: 1000 });
    const staleVm = buildView(staleView);
    assert.equal(staleVm.time.stale, true);
    assert.equal(staleVm.status.reconcile.code, 'sync_error');
    html = renderHtml(buildDashboardModel([staleView], { generatedAt: new Date('2026-01-04T00:00:00Z').toISOString() }));
    assert.match(html, /最近同步失败/);
    assert.match(html, /timeout/);
    assert.match(html, /快照已过期/);
    assert.match(html, /当前仍显示上次成功快照/);
  } finally {
    rmTempDir(dir);
  }
});

test('multiple workspaces render isolated sections with selector and no cross-account mixing', () => {
  const dir = makeTempDir();
  try {
    const ledger = new OfficialAccountLedger({ dataDir: dir });
    ledger.appendSnapshot(ledgerInput({
      identityOptions: { chatgptAccountId: 'acct_alpha', planType: 'plus' },
      usageOptions: { dates: [['2026-01-01', 111]] }
    }));
    ledger.appendSnapshot(ledgerInput({
      identityOptions: { chatgptAccountId: 'acct_beta', planType: 'business' },
      usageOptions: { dates: [['2026-01-01', 999]] }
    }));
    const views = ledger.listWorkspaces().map((h) => ledger.getCurrentView(h.workspace_scope_key, { now: new Date('2026-01-02T00:00:00Z') }));
    const model = buildDashboardModel(views);
    assert.equal(model.workspaceCount, 2);
    assert.equal(model.hasBusinessWorkspace, true);
    const html = renderHtml(model);
    assert.match(html, /id="workspace-select"/);
    const sections = html.match(/data-workspace-section="[^"]+"/g) || [];
    assert.equal(sections.length, 2);
    assert.equal(html.includes('Plus 个人工作空间'), true);
    assert.equal(html.includes('Business 工作空间'), true);
    assert.equal(html.includes('111') && html.includes('999'), true);
    assert.equal(html.includes('2,000'), false);
  } finally {
    rmTempDir(dir);
  }
});