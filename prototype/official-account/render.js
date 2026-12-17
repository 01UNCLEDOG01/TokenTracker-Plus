'use strict';

const { dayNumber } = require('../../src/lib/official-account/whitelist');
const { formatInteger } = require('./view-model');

function escapeHtml(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return escapeHtml(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function presenceLabel(state) {
  if (state === 'observed') return '已观测';
  if (state === 'null') return 'null（未返回数值）';
  return '字段缺失';
}

function renderTrendSvg(view) {
  const trend = view.trend || [];
  const coverage = view.coverage || {};
  if (trend.length === 0) {
    return '<div class="empty-inline">官方未返回可用的日桶（' + escapeHtml(coverage.semantics || 'unknown') + '），不会按 0 补齐。</div>';
  }
  const firstDate = coverage.windowStart || trend[0].date;
  const lastDate = coverage.windowEnd || trend[trend.length - 1].date;
  const firstDay = dayNumber(firstDate);
  const lastDay = dayNumber(lastDate);
  const span = Math.max(1, lastDay - firstDay + 1);
  const chartLeft = 24;
  const chartRight = 704;
  const chartTop = 16;
  const chartBottom = 176;
  const chartHeight = chartBottom - chartTop;
  const plotWidth = chartRight - chartLeft;
  const slot = plotWidth / span;
  const barWidth = Math.max(2, Math.min(18, slot - 2));
  const bars = trend.map((point) => {
    const day = dayNumber(point.date);
    const x = chartLeft + (day - firstDay) * slot + Math.max(0, (slot - barWidth) / 2);
    const h = point.isZero ? 2 : Math.max(2, Math.round(point.ratio * chartHeight));
    const y = chartBottom - h;
    const label = `${point.date}：${formatInteger(point.tokens)} tokens${point.isZero ? '（官方返回 0）' : ''}`;
    const fill = point.isZero ? 'var(--oai-gray-300)' : 'var(--brand-primary)';
    return `<rect x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${barWidth.toFixed(2)}" height="${h}" rx="1.5" fill="${fill}" data-date="${escapeHtml(point.date)}" data-kind="${escapeHtml(point.kind)}"><title>${escapeHtml(label)}</title></rect>`;
  }).join('');
  const grid = [0.25, 0.5, 0.75, 1].map((r) => {
    const y = chartBottom - Math.round(chartHeight * r);
    return `<line x1="${chartLeft}" y1="${y}" x2="${chartRight}" y2="${y}" stroke="var(--oai-gray-200)" stroke-width="1" stroke-dasharray="3 4"/>`;
  }).join('');
  return `<svg class="trend-svg" viewBox="0 0 720 208" role="img" aria-label="OpenAI 官方账户每日 Token 趋势，${escapeHtml(firstDate)} 至 ${escapeHtml(lastDate)}">
    ${grid}
    <line x1="${chartLeft}" y1="${chartBottom}" x2="${chartRight}" y2="${chartBottom}" stroke="var(--oai-gray-300)" stroke-width="1"/>
    ${bars}
    <text x="${chartLeft}" y="198" class="svg-label">${escapeHtml(firstDate)}</text>
    <text x="${chartRight}" y="198" text-anchor="end" class="svg-label">${escapeHtml(lastDate)}</text>
    <text x="${chartLeft}" y="12" class="svg-label">峰值 ${escapeHtml(view.summary.peakDailyTokensFormatted)}</text>
  </svg>`;
}

function renderStatusBanner(view) {
  const banners = [];
  const status = view.status;
  if (status.lastErrorCategory) {
    banners.push(`<div class="banner banner-warn"><strong>最近同步失败</strong>：${escapeHtml(status.lastErrorCategory)}。当前仍显示上次成功快照，不会用失败结果覆盖。</div>`);
  }
  if (status.pendingRevision) {
    banners.push(`<div class="banner banner-info"><strong>官方修订待二次确认</strong>：检测到向下修订或历史窗口缩短，第二次一致观测后才更新当前快照（待确认快照 ${escapeHtml(status.pendingRevision.snapshotId)}）。</div>`);
  }
  if (status.unresolvedConflict) {
    banners.push(`<div class="banner banner-warn"><strong>同日采集冲突</strong>：同一采集时间返回了不同内容，已保留原快照并标记冲突，未自动覆盖。</div>`);
  }
  if (status.stale) {
    banners.push(`<div class="banner banner-warn"><strong>快照已过期</strong>：超过 ${Math.round((view.time.staleThresholdMs || 0) / 3600000)} 小时未成功同步。</div>`);
  }
  if (status.dataState !== 'complete') {
    banners.push(`<div class="banner banner-warn"><strong>数据不完整</strong>：当前快照状态为 ${escapeHtml(status.dataState)}，缺失或 null 字段不会按 0 显示。</div>`);
  }
  if (banners.length === 0) {
    banners.push('<div class="banner banner-ok"><strong>只读同步正常</strong>：显示最近一次成功快照；官方账户账本与本地 Codex 工具账本完全独立。</div>');
  }
  return banners.join('');
}

function renderDailyDetails(view) {
  const rows = view.daily.slice().reverse().map((d) => {
    const highlight = d.date === view.highlightDate ? ' class="row-highlight"' : '';
    const kind = d.kind === 'explicit_zero'
      ? '<span class="tag tag-muted">官方零值</span>'
      : '<span class="tag tag-ok">已观测</span>';
    return `<tr${highlight}><td class="mono">${escapeHtml(d.date)}</td><td class="num mono">${escapeHtml(d.tokensFormatted)}</td><td>${kind}</td></tr>`;
  }).join('');
  const coverage = view.coverage || {};
  const missingNote = coverage.missingDaysWithinWindow > 0
    ? `窗口内缺失 ${coverage.missingDaysWithinWindow} 天：缺失桶不会转换为 0，也不在此表中伪造行。`
    : '窗口内未发现缺失桶。';
  return `<details class="details" data-persist-id="${escapeHtml(view.account.workspaceScopeKey)}-daily">
    <summary>每日明细（${view.daily.length} 个官方日桶）<span class="summary-hint">按需展开</span></summary>
    <div class="details-body">
      <p class="note">官方日期标签：<span class="mono">YYYY-MM-DD</span>；时区状态：<span class="mono">${escapeHtml(view.time.officialDateLabelTimezone)}</span>。${escapeHtml(missingNote)}</p>
      <div class="table-wrap">
        <table>
          <thead><tr><th>官方日期标签</th><th class="num">Token（精确整数）</th><th>状态</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </div>
  </details>`;
}

function renderCoverageDetails(view) {
  const presence = view.summary.presence || {};
  const presenceRows = Object.keys(presence).map((k) => {
    const display = k === 'lifetimeTokens' ? view.summary.lifetimeTokensFormatted
      : k === 'peakDailyTokens' ? view.summary.peakDailyTokensFormatted
        : k === 'longestRunningTurnSec' ? view.summary.longestRunningTurnFormatted
          : k === 'currentStreakDays' ? view.summary.currentStreakFormatted
            : view.summary.longestStreakFormatted;
    return `<tr><td class="mono">${escapeHtml(k)}</td><td>${escapeHtml(presenceLabel(presence[k]))}</td><td class="num">${escapeHtml(display)}</td></tr>`;
  }).join('');
  const consistency = view.consistency || {};
  const coverage = view.coverage || {};
  return `<details class="details" data-persist-id="${escapeHtml(view.account.workspaceScopeKey)}-coverage">
    <summary>覆盖范围、统计口径与可信状态<span class="summary-hint">按需展开</span></summary>
    <div class="details-body">
      <div class="kv-grid">
        <div><span class="kv-label">数据来源</span><span class="kv-value">${escapeHtml(view.source.label)} · <span class="mono">${escapeHtml(view.source.method)}</span></span></div>
        <div><span class="kv-label">协议版本</span><span class="kv-value mono">${escapeHtml(view.source.protocolVersion)}</span></div>
        <div><span class="kv-label">客户端</span><span class="kv-value">${escapeHtml(view.client.kind || '—')} · <span class="mono">${escapeHtml(view.client.version || '—')}</span></span></div>
        <div><span class="kv-label">采集时间（本地）</span><span class="kv-value">${formatDateTime(view.time.capturedAt)}</span></div>
        <div><span class="kv-label">接收时间（本地）</span><span class="kv-value">${formatDateTime(view.time.receivedAt)}</span></div>
        <div><span class="kv-label">最后成功同步</span><span class="kv-value">${formatDateTime(view.time.lastSuccessAt)}</span></div>
        <div><span class="kv-label">官方日桶范围</span><span class="kv-value"><span class="mono">${escapeHtml(coverage.windowStart || '—')}</span> ～ <span class="mono">${escapeHtml(coverage.windowEnd || '—')}</span></span></div>
        <div><span class="kv-label">桶数量 / 活跃日 / 窗口缺失</span><span class="kv-value">${escapeHtml(coverage.bucketCount ?? '—')} / ${escapeHtml(coverage.activeDayCount ?? '—')} / ${escapeHtml(coverage.missingDaysWithinWindow ?? '—')}</span></div>
        <div><span class="kv-label">历史窗口保证</span><span class="kv-value">否（仅代表本次返回的日桶范围）</span></div>
        <div><span class="kv-label">修订顺序确定性</span><span class="kv-value mono">${escapeHtml(view.status.orderingCertainty)}</span></div>
        <div><span class="kv-label">快照一致性</span><span class="kv-value mono">${escapeHtml(consistency.status || '—')}</span></div>
        <div><span class="kv-label">快照修订次数</span><span class="kv-value">${escapeHtml(view.snapshot.revisionCount)}</span></div>
        <div><span class="kv-label">匿名工作空间标识</span><span class="kv-value mono">${escapeHtml(view.account.workspaceAlias || '未验证')}</span></div>
        <div><span class="kv-label">身份来源</span><span class="kv-value mono">${escapeHtml(view.account.identityStability || 'unverified')}</span></div>
      </div>
      <h4>汇总字段存在性（严格区分已观测 / null / 缺失）</h4>
      <div class="table-wrap">
        <table>
          <thead><tr><th>官方字段</th><th>状态</th><th class="num">值</th></tr></thead>
          <tbody>${presenceRows}</tbody>
        </table>
      </div>
      <h4>产品与口径约束</h4>
      <ul class="policy-list">
        <li>官方账户账本独立于 Codex 工具账本，不相加、不覆盖；不进入生产首页总量。</li>
        <li>官方总量不拆分到模型、设备、项目或会话；官方日桶不伪造为小时级记录。</li>
        <li>缺桶不按 0 处理；空数组、null、字段缺失分别记录。</li>
        <li>历史窗口缩短或向下修订须由第二次一致观测确认；旧快照永久保留。</li>
        <li>Business 工作空间尚未真实验证时，不会伪造或合并 Business 数据。</li>
      </ul>
    </div>
  </details>`;
}

function renderWorkspaceSection(view, selected, model) {
  const mainHidden = selected ? '' : ' hidden';
  const sourceBadge = view.status.stale ? '<span class="badge badge-warn">过期</span>' : '<span class="badge badge-ok">最新</span>';
  const highlightBlock = view.highlightedDay
    ? `<div class="callout"><div><span class="callout-label">${escapeHtml(view.highlightDate)} 官方值</span><span class="callout-value mono">${escapeHtml(view.highlightedDay.tokensFormatted)}</span></div><span class="callout-note">原始日桶整数，不做四舍五入</span></div>`
    : '';
  const latestBlock = view.latestDay
    ? `<div class="callout"><div><span class="callout-label">最近官方日桶 ${escapeHtml(view.latestDay.date)}</span><span class="callout-value mono">${escapeHtml(view.latestDay.tokensFormatted)}</span></div><span class="callout-note">日粒度</span></div>`
    : '';
  const accountAlias = view.account.workspaceAlias ? `workspace:${view.account.workspaceAlias}` : '未验证工作空间';
  const accountLabel = view.account.accountAlias ? `account:${view.account.accountAlias}` : '未验证账户';
  return `<section class="workspace-section" data-workspace-section="${escapeHtml(view.account.workspaceScopeKey || '')}"${mainHidden}>
    <div class="card">
      <div class="card-head">
        <div>
          <h2>OpenAI 官方账户活动</h2>
          <p class="sub">独立官方账户账本 · 只读协议采集 · 不接入生产 Dashboard 首页总量</p>
        </div>
        <div class="head-badges">${sourceBadge}<span class="badge badge-neutral">官方 Codex App Server</span></div>
      </div>
      <div class="identity-row">
        <div class="avatar" aria-hidden="true">OA</div>
        <div class="identity-main">
          <div class="identity-title">${escapeHtml(view.account.displayName)} <span class="badge badge-plan">${escapeHtml(view.account.planLabel)}</span></div>
          <div class="identity-sub mono">${escapeHtml(accountLabel)} · ${escapeHtml(accountAlias)}</div>
        </div>
        <div class="identity-meta">
          <span class="kv-label">最近成功同步</span>
          <span class="kv-value">${formatDateTime(view.time.lastSuccessAt)}</span>
        </div>
      </div>
      <div class="status-banners">${renderStatusBanner(view)}</div>
      <div class="stats-grid">
        <div class="stat">
          <span class="stat-label">官方累计 Token</span>
          <span class="stat-value mono" data-field="lifetimeTokens">${escapeHtml(view.summary.lifetimeTokensFormatted)}</span>
          <span class="stat-note">${escapeHtml(presenceLabel(view.summary.presence.lifetimeTokens))}</span>
        </div>
        <div class="stat">
          <span class="stat-label">官方单日峰值</span>
          <span class="stat-value mono">${escapeHtml(view.summary.peakDailyTokensFormatted)}</span>
          <span class="stat-note">峰值统计</span>
        </div>
        <div class="stat">
          <span class="stat-label">当前连续活跃</span>
          <span class="stat-value">${escapeHtml(view.summary.currentStreakFormatted)}</span>
          <span class="stat-note">最长 ${escapeHtml(view.summary.longestStreakFormatted)}</span>
        </div>
        <div class="stat">
          <span class="stat-label">最长任务时长</span>
          <span class="stat-value">${escapeHtml(view.summary.longestRunningTurnFormatted)}</span>
          <span class="stat-note">官方汇总字段</span>
        </div>
      </div>
      <div class="callout-row">${latestBlock}${highlightBlock}</div>
      <div class="chart-block">
        <div class="chart-head">
          <span class="chart-title">官方每日 Token 趋势</span>
          <span class="chart-sub">${escapeHtml(view.coverage.windowStart || '—')} ～ ${escapeHtml(view.coverage.windowEnd || '—')} · ${escapeHtml(view.coverage.bucketCount ?? 0)} 个日桶</span>
        </div>
        ${renderTrendSvg(view)}
      </div>
      <div class="meta-strip">
        <span>来源：<span class="mono">${escapeHtml(view.source.method)}</span> · ${escapeHtml(view.source.label)}</span>
        <span>协议：<span class="mono">${escapeHtml(view.source.protocolVersion)}</span></span>
        <span>客户端：${escapeHtml(view.client.kind || '—')} <span class="mono">${escapeHtml(view.client.version || '—')}</span></span>
        <span>对账状态：${escapeHtml(view.status.reconcile.label)}</span>
      </div>
      ${renderDailyDetails(view)}
      ${renderCoverageDetails(view)}
      <details class="details" data-persist-id="${escapeHtml(view.account.workspaceScopeKey)}-isolation">
        <summary>隔离说明与影响范围<span class="summary-hint">按需展开</span></summary>
        <div class="details-body">
          <ul class="policy-list">
            <li>本原型仅读取官方 <span class="mono">account/read</span> 与 <span class="mono">account/usage/read</span>（只读），不读取或输出登录令牌，不修改 Codex 登录状态。</li>
            <li>快照写入仓库外隔离数据目录，不写入本地现役 Token 数据库，不同步云端，不修改排行榜、成就、称号、费用与设备分布。</li>
            <li>当前快照 ID：<span class="mono">${escapeHtml(view.snapshot.id)}</span>；内容哈希：<span class="mono">${escapeHtml(String(view.snapshot.contentHash).slice(0, 16))}…</span></li>
          </ul>
        </div>
      </details>
    </div>
  </section>`;
}

function renderHtml(model, options = {}) {
  const views = model.views || [];
  const selectedKey = model.selectedWorkspaceKey;
  const selector = views.length > 1
    ? `<label class="workspace-picker">切换工作空间
        <select id="workspace-select">${views.map((v) => `<option value="${escapeHtml(v.account.workspaceScopeKey)}"${v.account.workspaceScopeKey === selectedKey ? ' selected' : ''}>${escapeHtml(v.account.displayName)} · ${escapeHtml(v.account.workspaceAlias || 'unverified')}</option>`).join('')}</select>
      </label>`
    : '';
  let content;
  if (views.length === 0) {
    content = `<section class="card empty-card">
      <h2>OpenAI 官方账户活动</h2>
      <p class="sub">隔离原型尚未取得可展示的官方账户快照。</p>
      <div class="empty-inline">未伪造示例数据。请先在本机隔离环境运行只读同步（个人 Plus 账户），成功后此页面将展示官方累计、每日 Token、峰值与趋势。</div>
      ${model.lastErrorCategory ? `<div class="banner banner-warn">最近同步错误类别：${escapeHtml(model.lastErrorCategory)}</div>` : ''}
    </section>`;
  } else {
    content = views.map((v) => renderWorkspaceSection(v, v.account.workspaceScopeKey === selectedKey, model)).join('');
  }
  const safeModel = JSON.stringify({
    schemaVersion: model.schemaVersion,
    workspaceCount: model.workspaceCount,
    selectedWorkspaceKey: model.selectedWorkspaceKey
  }).replace(/</g, '\\u003c');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OpenAI 官方账户活动（隔离原型）</title>
<style>
:root {
  color-scheme: light;
  --oai-white: #fafafa;
  --oai-gray-50: #f6f9f6;
  --oai-gray-100: #eef4ee;
  --oai-gray-200: #d8e1d8;
  --oai-gray-300: #c0cbbf;
  --oai-gray-400: #95a395;
  --oai-gray-500: #677667;
  --oai-gray-600: #4d594d;
  --oai-gray-700: #343d34;
  --oai-gray-800: #1d241d;
  --oai-gray-900: #0f130f;
  --brand-primary: #059669;
  --brand-primary-dark: #047857;
  --brand-50: #ecfdf5;
  --brand-100: #d1fae5;
  --amber: #f59e0b;
  --oai-warning: #f59e0b;
  --oai-error: #ef4444;
  --oai-font-sans: -apple-system, blinkmacsystemfont, "Segoe UI", roboto, oxygen, ubuntu, sans-serif;
  --oai-font-mono: "SF Mono", sfmono-regular, ui-monospace, menlo, monaco, consolas, monospace;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--oai-gray-50); color: var(--oai-gray-900); font-family: var(--oai-font-sans); font-size: 14px; line-height: 1.5; }
.page { max-width: 1040px; margin: 0 auto; padding: 24px 16px 48px; }
.topbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 16px; }
.topbar h1 { font-size: 20px; margin: 0; font-weight: 600; letter-spacing: -0.01em; }
.topbar p { margin: 4px 0 0; color: var(--oai-gray-500); font-size: 13px; }
.top-badges { display: flex; flex-wrap: wrap; gap: 6px; }
.badge { display: inline-flex; align-items: center; border: 1px solid var(--oai-gray-200); border-radius: 999px; padding: 2px 8px; font-size: 11px; font-weight: 500; background: #fff; color: var(--oai-gray-600); white-space: nowrap; }
.badge-ok { border-color: #a7f3d0; background: var(--brand-50); color: var(--brand-primary-dark); }
.badge-warn { border-color: #fde68a; background: #fffbeb; color: #b45309; }
.badge-neutral { color: var(--oai-gray-600); }
.badge-plan { border-color: var(--brand-200, #a7f3d0); color: var(--brand-primary-dark); background: var(--brand-50); margin-left: 4px; }
.workspace-picker { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; color: var(--oai-gray-600); margin-bottom: 12px; }
.workspace-picker select { border: 1px solid var(--oai-gray-300); border-radius: 8px; padding: 5px 8px; font-size: 13px; background: #fff; color: var(--oai-gray-900); }
.card { background: #fff; border: 1px solid var(--oai-gray-200); border-radius: 12px; padding: 20px; box-shadow: 0 1px 2px rgba(15, 19, 15, 0.03); }
.card-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; flex-wrap: wrap; }
.card-head h2 { margin: 0; font-size: 15px; font-weight: 600; }
.sub { margin: 4px 0 0; font-size: 12px; color: var(--oai-gray-500); }
.head-badges { display: flex; gap: 6px; flex-wrap: wrap; }
.identity-row { display: flex; align-items: center; gap: 12px; margin-top: 16px; padding: 12px; border: 1px solid var(--oai-gray-200); border-radius: 10px; background: var(--oai-gray-50); flex-wrap: wrap; }
.avatar { width: 38px; height: 38px; border-radius: 10px; background: var(--brand-primary); color: #fff; display: flex; align-items: center; justify-content: center; font-weight: 600; font-size: 13px; letter-spacing: 0.02em; }
.identity-main { flex: 1 1 240px; min-width: 0; }
.identity-title { font-size: 14px; font-weight: 600; }
.identity-sub { font-size: 11px; color: var(--oai-gray-500); overflow-wrap: anywhere; }
.identity-meta { display: flex; flex-direction: column; gap: 2px; }
.status-banners { display: grid; gap: 8px; margin-top: 12px; }
.banner { border-radius: 8px; padding: 8px 10px; font-size: 12px; border: 1px solid var(--oai-gray-200); background: #fff; }
.banner-ok { border-color: #a7f3d0; background: var(--brand-50); color: #065f46; }
.banner-warn { border-color: #fde68a; background: #fffbeb; color: #92400e; }
.banner-info { border-color: #bfdbfe; background: #eff6ff; color: #1e40af; }
.stats-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; margin-top: 14px; }
.stat { border: 1px solid var(--oai-gray-200); border-radius: 10px; padding: 12px; background: #fff; display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.stat-label { font-size: 11px; font-weight: 500; color: var(--oai-gray-500); text-transform: uppercase; letter-spacing: 0.05em; }
.stat-value { font-size: 22px; font-weight: 600; letter-spacing: -0.02em; overflow-wrap: anywhere; }
.stat-note { font-size: 11px; color: var(--oai-gray-500); }
.callout-row { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 12px; }
.callout { flex: 1 1 240px; display: flex; align-items: center; justify-content: space-between; gap: 10px; border: 1px solid var(--oai-gray-200); border-radius: 10px; padding: 10px 12px; background: var(--oai-gray-50); }
.callout-label { display: block; font-size: 11px; color: var(--oai-gray-500); }
.callout-value { font-size: 17px; font-weight: 600; }
.callout-note { font-size: 11px; color: var(--oai-gray-500); text-align: right; }
.chart-block { margin-top: 14px; border: 1px solid var(--oai-gray-200); border-radius: 10px; padding: 12px; }
.chart-head { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 8px; align-items: baseline; margin-bottom: 4px; }
.chart-title { font-size: 13px; font-weight: 600; }
.chart-sub { font-size: 11px; color: var(--oai-gray-500); }
.trend-svg { width: 100%; height: auto; display: block; }
.svg-label { font-size: 10px; fill: var(--oai-gray-500); font-family: var(--oai-font-sans); }
.meta-strip { display: flex; flex-wrap: wrap; gap: 6px 14px; margin-top: 12px; font-size: 11px; color: var(--oai-gray-500); }
.details { border-top: 1px solid var(--oai-gray-200); margin-top: 14px; padding-top: 12px; }
.details summary { cursor: pointer; font-size: 13px; font-weight: 500; color: var(--oai-gray-700); list-style: none; display: flex; justify-content: space-between; gap: 8px; align-items: center; }
.details summary::-webkit-details-marker { display: none; }
.details summary::after { content: '▾'; color: var(--oai-gray-400); font-size: 12px; margin-left: auto; }
.details[open] summary::after { content: '▴'; }
.summary-hint { font-size: 11px; color: var(--oai-gray-400); font-weight: 400; margin-left: 8px; }
.details-body { margin-top: 10px; }
.note { font-size: 12px; color: var(--oai-gray-500); margin: 0 0 10px; }
.table-wrap { overflow-x: auto; border: 1px solid var(--oai-gray-200); border-radius: 8px; }
table { border-collapse: collapse; width: 100%; font-size: 12px; }
th, td { text-align: left; padding: 7px 10px; border-bottom: 1px solid var(--oai-gray-100); white-space: nowrap; }
th { font-size: 11px; color: var(--oai-gray-500); font-weight: 500; background: var(--oai-gray-50); }
tbody tr:last-child td { border-bottom: none; }
tr.row-highlight td { background: #f0fdf4; font-weight: 500; }
.num { text-align: right; }
.mono { font-family: var(--oai-font-mono); }
.tag { display: inline-flex; border-radius: 999px; padding: 1px 7px; font-size: 10px; border: 1px solid var(--oai-gray-200); }
.tag-ok { border-color: #a7f3d0; background: var(--brand-50); color: var(--brand-primary-dark); }
.tag-muted { background: var(--oai-gray-100); color: var(--oai-gray-600); }
.kv-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px 16px; margin-bottom: 12px; }
.kv-grid > div { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.kv-label { font-size: 11px; color: var(--oai-gray-500); }
.kv-value { font-size: 12px; overflow-wrap: anywhere; }
.details h4 { font-size: 12px; margin: 14px 0 8px; font-weight: 600; }
.policy-list { margin: 0; padding-left: 18px; font-size: 12px; color: var(--oai-gray-600); display: grid; gap: 4px; }
.empty-card { text-align: center; padding: 36px 20px; }
.empty-card h2 { margin: 0 0 8px; }
.empty-inline { font-size: 12px; color: var(--oai-gray-500); padding: 12px; border: 1px dashed var(--oai-gray-300); border-radius: 8px; margin-top: 8px; }
footer { margin-top: 16px; font-size: 11px; color: var(--oai-gray-400); text-align: center; }
@media (max-width: 760px) {
  .stats-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .kv-grid { grid-template-columns: 1fr; }
  .card { padding: 14px; }
}
</style>
</head>
<body>
<div class="page">
  <div class="topbar">
    <div>
      <h1>OpenAI 官方账户活动 <span class="badge badge-neutral">隔离原型</span></h1>
      <p>独立官方账户快照 · 真实个人 Plus 账户数据仅保存在本机隔离目录 · 不改变现有 Codex 卡片与首页总量</p>
    </div>
    <div class="top-badges">
      <span class="badge badge-ok">只读</span>
      <span class="badge badge-neutral">官方 codex app-server --stdio</span>
      <span class="badge badge-neutral">W05 原型</span>
    </div>
  </div>
  ${selector}
  ${content}
  <footer>TokenTracker Plus · TT-OAI-V1 W05 隔离原型 · 官方日粒度 · 官方账户账本与本地工具账本独立</footer>
</div>
<script id="tt-prototype-model" type="application/json">${safeModel}</script>
<script>
(function () {
  var STORAGE_KEY = 'tt.officialPrototype.v1';
  var pref = {};
  try { pref = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {}; } catch (e) { pref = {}; }
  function save() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(pref)); } catch (e) {}
  }
  var select = document.getElementById('workspace-select');
  var sections = Array.prototype.slice.call(document.querySelectorAll('[data-workspace-section]'));
  function applyWorkspace(key) {
    var exists = sections.some(function (sec) { return sec.getAttribute('data-workspace-section') === key; });
    if (!exists && sections.length) key = sections[0].getAttribute('data-workspace-section');
    sections.forEach(function (sec) {
      sec.hidden = sec.getAttribute('data-workspace-section') !== key;
    });
    if (select && key) select.value = key;
    pref.workspaceScopeKey = key;
    save();
  }
  if (sections.length) {
    var initial = pref.workspaceScopeKey || (select ? select.value : sections[0].getAttribute('data-workspace-section'));
    applyWorkspace(initial);
  }
  if (select) {
    select.addEventListener('change', function () { applyWorkspace(select.value); });
  }
  Array.prototype.slice.call(document.querySelectorAll('details[data-persist-id]')).forEach(function (details) {
    var id = details.getAttribute('data-persist-id');
    if (pref.details && typeof pref.details[id] === 'boolean') details.open = pref.details[id];
    details.addEventListener('toggle', function () {
      pref.details = pref.details || {};
      pref.details[id] = details.open;
      save();
    });
  });
})();
</script>
</body>
</html>`;
}

module.exports = { escapeHtml, renderHtml, renderTrendSvg };