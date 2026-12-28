/* eslint-disable no-console */
'use strict';

/**
 * TT-OAI-V4 W08: `official-account` CLI.
 *
 *   tracker official-account status [--json]
 *   tracker official-account workspaces [--json]
 *   tracker official-account bind --workspace <scopeKey> [--json]
 *   tracker official-account unbind [--json]
 *
 * The command writes the same `bound_workspace` record the dashboard action
 * writes, so a headless machine (or a machine whose dashboard is not running)
 * can pin its tracked official ledger. It never invents an identity: the
 * binding fingerprint is copied from the ledger snapshot itself.
 */

const path = require('node:path');

function parseArgs(argv) {
  const options = { json: false, workspace: null, offset: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') options.json = true;
    else if (arg === '--offset') {
      const value = Number(argv[i + 1]);
      if (Number.isFinite(value)) options.offset = Math.trunc(value);
      i += 1;
    } else if (arg === '--workspace' || arg === '-w') {
      options.workspace = argv[i + 1] ? String(argv[i + 1]) : null;
      i += 1;
    } else if (arg.startsWith('--workspace=')) {
      options.workspace = arg.slice('--workspace='.length);
    }
  }
  return options;
}

async function openLedger() {
  const { resolveTrackerPaths } = require('../lib/tracker-paths');
  const { OfficialAccountLedger } = require('../lib/official-account/ledger');
  const { trackerDir } = await resolveTrackerPaths();
  const dataDir = path.join(trackerDir, 'official-account');
  return { ledger: new OfficialAccountLedger({ dataDir }), dataDir };
}

function describeWorkspace(view) {
  const snapshot = (view && view.snapshot) || {};
  const identity = snapshot.identity || {};
  const lifetime = snapshot.summary
    ? (snapshot.summary.lifetimeTokens != null ? snapshot.summary.lifetimeTokens : snapshot.summary.lifetime_tokens)
    : null;
  return {
    workspace_scope_key: view.workspaceScopeKey,
    plan_type: snapshot.plan_type || null,
    account_alias: identity.account_alias || null,
    workspace_alias: identity.workspace_alias || null,
    backend_origin_hash: identity.backend_origin_hash || null,
    identity_stability: identity.identity_stability || null,
    official_lifetime_tokens: lifetime == null ? null : String(lifetime),
    window: snapshot.coverage
      ? { from: snapshot.coverage.windowStart || null, to: snapshot.coverage.windowEnd || null }
      : null,
    captured_at: snapshot.captured_at || null,
    stale: Boolean(view.stale)
  };
}

function listWorkspaces(ledger) {
  const heads = ledger.listWorkspaces({ includeUnbound: false });
  const out = [];
  for (const head of heads) {
    const view = ledger.getCurrentView(head.workspace_scope_key);
    if (view) out.push({ view, summary: describeWorkspace(view) });
  }
  return out;
}

function printStatus(payload) {
  const lines = [];
  lines.push(`official account binding: ${payload.binding ? payload.binding.status : 'not_configured'}`);
  if (payload.binding) {
    lines.push(`  bound workspace : ${payload.binding.workspace_scope_key}`);
    lines.push(`  plan (info only): ${payload.binding.plan_type || 'unknown'}`);
    lines.push(`  matcher         : ${payload.binding.matcher}`);
    lines.push(`  bound at        : ${payload.binding.bound_at || 'unknown'} via ${payload.binding.binding_source}`);
  }
  lines.push('');
  lines.push('workspaces on this machine:');
  for (const ws of payload.workspaces) {
    const marker = payload.binding && payload.binding.workspace_scope_key === ws.workspace_scope_key ? '*' : ' ';
    lines.push(`  ${marker} ${ws.workspace_scope_key}  plan=${ws.plan_type || 'unknown'}  lifetime=${ws.official_lifetime_tokens || 'n/a'}  window=${ws.window ? `${ws.window.from}..${ws.window.to}` : 'n/a'}  captured=${ws.captured_at || 'n/a'}`);
  }
  return lines.join('\n');
}

async function cmdOfficialAccount(argv) {
  const [sub = 'status', ...rest] = argv;
  const options = parseArgs(rest);
  const { ledger } = await openLedger();
  const { buildBinding, normalizeBinding, BINDING_STATUS } = require('../lib/official-account/binding');

  if (sub === 'workspaces' || sub === 'status') {
    const workspaces = listWorkspaces(ledger).map((entry) => entry.summary);
    const binding = normalizeBinding(ledger.loadState().bound_workspace);
    const payload = { ok: true, binding, workspaces };
    if (options.json) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }
    console.log(printStatus(payload));
    return;
  }

  if (sub === 'bind') {
    if (!options.workspace) {
      console.error('usage: tracker official-account bind --workspace <scopeKey>');
      process.exitCode = 2;
      return;
    }
    const found = listWorkspaces(ledger).find((entry) => entry.view.workspaceScopeKey === options.workspace);
    if (!found) {
      console.error(`unknown workspace: ${options.workspace}`);
      process.exitCode = 2;
      return;
    }
    const binding = buildBinding(found.view, { source: 'cli' });
    if (!binding) {
      console.error('workspace identity is not bindable');
      process.exitCode = 2;
      return;
    }
    const saved = ledger.setBoundWorkspace(binding);
    if (options.json) console.log(JSON.stringify({ ok: true, binding: saved }, null, 2));
    else console.log(`bound ${saved.workspace_scope_key} (plan=${saved.plan_type || 'unknown'}, matcher=${saved.matcher})`);
    return;
  }

  if (sub === 'unbind') {
    const saved = ledger.setBoundWorkspace(null);
    if (options.json) console.log(JSON.stringify({ ok: true, binding: saved }, null, 2));
    else console.log('binding cleared; supplement falls back to the active workspace');
    return;
  }

  if (sub === 'boundary') {
    // Read-only diagnostic: bucket the LOCAL hourly ledger under several
    // candidate day boundaries and report how well each explains the official
    // buckets. Never shifts a bucket, never rewrites a total.
    const fs = require('node:fs');
    const { resolveQueuePath } = require('../lib/local-api');
    const { probeDayBoundary } = require('../lib/official-account/day-boundary');
    const { evaluateBinding } = require('../lib/official-account/binding');
    const { foldLocalLedgerRows } = require('../lib/official-account/fusion-input');
    const state = ledger.loadState();
    const views = listWorkspaces(ledger).map((entry) => entry.view);
    // Use the same tracked/active ledger as the dashboard, not the first
    // workspace alphabetically. An unresolved binding must never fall back.
    const target = state.bound_workspace
      ? evaluateBinding(normalizeBinding(state.bound_workspace), views).view
      : views.find((view) => view.workspaceScopeKey === state.active_workspace_scope_key) || views[0];
    if (!target) {
      console.error('no official workspace ledger available');
      process.exitCode = 2;
      return;
    }
    const snapshot = target.snapshot || {};
    const buckets = Array.isArray(snapshot.daily_buckets) ? snapshot.daily_buckets : [];
    const officialDays = buckets.map((bucket) => ({
      date: bucket.date || bucket.day || null,
      tokens: bucket.tokens != null ? bucket.tokens : bucket.totalTokens
    }));
    const queuePath = resolveQueuePath();
    const rows = [];
    if (fs.existsSync(queuePath)) {
      for (const line of fs.readFileSync(queuePath, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (!row || String(row.source || '').toLowerCase() !== 'codex') continue;
        rows.push(row);
      }
    }
    const offsets = [0, 480, 540];
    if (options.offset != null) offsets.push(options.offset);
    // Appended rows can replace a previous total, including correction to zero.
    // Fold read-only; this command must not refresh or write queue sidecars.
    const report = probeDayBoundary({ officialDays, localRows: foldLocalLedgerRows(rows), offsets: [...new Set(offsets)] });
    report.notes = [...(report.notes || []), 'local_codex_all_accounts_not_verified_workspace_overlap'];
    if (options.json) {
      console.log(JSON.stringify({ ok: true, workspace_scope_key: target.workspaceScopeKey, queue_path: queuePath, ...report }, null, 2));
      return;
    }
    console.log(`workspace: ${target.workspaceScopeKey}  window: ${report.window ? `${report.window.from}..${report.window.to}` : 'n/a'}`);
    if (report.status === 'no_official_days') {
      console.log('No official daily buckets are available for a boundary comparison.');
      console.log('Local scope: all Codex on this device, not verified workspace overlap.');
      return;
    }
    console.log(`official total: ${report.official_total_tokens}  days: ${report.official_day_count}`);
    console.log('');
    console.log('Local scope: all Codex on this device, not verified workspace overlap.');
    console.log('offset  overlap        residual       local>official  official-only  local-only  coverage');
    for (const c of report.candidates) {
      const label = `${c.offset_minutes >= 0 ? '+' : ''}${c.offset_minutes}m`;
      console.log(`${label.padEnd(7)} ${String(c.local_overlap_tokens).padEnd(14)} ${String(c.residual_tokens).padEnd(14)} ${String(c.days_local_exceeds_official).padEnd(15)} ${String(c.days_official_without_local).padEnd(14)} ${String(c.days_local_without_official).padEnd(11)} ${c.coverage_ratio == null ? 'n/a' : `${(c.coverage_ratio * 100).toFixed(1)}%`}`);
    }
    console.log('');
    console.log(`best fit (diagnostic only): ${report.best_fit_offset_minutes >= 0 ? '+' : ''}${report.best_fit_offset_minutes}m`);
    return;
  }

  if (sub === 'verify') {    // Read-only: resolve the persisted binding against the ledger on disk.
    const { evaluateBinding } = require('../lib/official-account/binding');
    const binding = normalizeBinding(ledger.loadState().bound_workspace);
    const views = listWorkspaces(ledger).map((entry) => entry.view);
    const evaluation = evaluateBinding(binding, views);
    const payload = {
      ok: evaluation.status === BINDING_STATUS.BOUND,
      status: evaluation.status,
      workspace_scope_key: evaluation.workspace_scope_key,
      plan_type: evaluation.plan_type,
      notes: evaluation.notes
    };
    if (options.json) console.log(JSON.stringify(payload, null, 2));
    else console.log(`${payload.status}${payload.workspace_scope_key ? ` -> ${payload.workspace_scope_key}` : ''}${payload.notes.length ? ` (${payload.notes.join(', ')})` : ''}`);
    if (!payload.ok) process.exitCode = 1;
    return;
  }

  console.error(`unknown subcommand: ${sub}`);
  process.exitCode = 2;
}

module.exports = { cmdOfficialAccount };
