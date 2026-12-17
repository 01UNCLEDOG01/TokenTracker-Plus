#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const { OfficialAccountAdapter } = require('../../src/lib/official-account/adapter');
const { buildDashboardModel } = require('./view-model');
const { renderHtml } = require('./render');

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        args[key] = next;
        i += 1;
      } else {
        args[key] = true;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

function requireDataDir(args) {
  if (!args['data-dir'] || args['data-dir'] === true) {
    console.error('Missing required --data-dir <isolated directory outside production data>');
    process.exit(2);
  }
  return path.resolve(String(args['data-dir']));
}

function makeAdapter(args) {
  const dataDir = requireDataDir(args);
  return new OfficialAccountAdapter({
    dataDir,
    binaryOptions: {
      preference: args.preference && args.preference !== true ? String(args.preference) : 'auto'
    }
  });
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0] || 'help';
  if (cmd === 'help' || args.help) {
    console.log(`TT-OAI-V1 W05 isolated official account prototype\n\nCommands:\n  sync    --data-dir <dir> [--binary <path>] [--preference auto|desktop|npm|path]\n  status  --data-dir <dir>\n  render  --data-dir <dir> --out <html-file>\n  enable  --data-dir <dir>\n  disable --data-dir <dir>\n  unbind  --data-dir <dir> --workspace <scopeKey>\n  serve   --html <file> [--port 17955]\n\nAll sync output is whitelisted; raw protocol payloads and credentials are never printed or stored.`);
    return;
  }
  if (cmd === 'serve') {
    const file = args.html && args.html !== true ? path.resolve(String(args.html)) : null;
    if (!file || !fs.existsSync(file)) {
      console.error('serve requires --html <existing file>');
      process.exit(2);
    }
    const port = args.port ? Number(args.port) : 17955;
    const html = fs.readFileSync(file, 'utf8');
    const server = http.createServer((req, res) => {
      if (req.url === '/' || req.url === '/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(html);
      } else {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
      }
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    const addr = server.address();
    console.log(`Serving prototype on http://127.0.0.1:${addr.port}/ (Ctrl+C to stop)`);
    return;
  }

  const adapter = makeAdapter(args);
  if (cmd === 'enable') {
    printJson({ ok: true, ...adapter.enable() });
    return;
  }
  if (cmd === 'disable') {
    printJson({ ok: true, ...adapter.disable() });
    return;
  }
  if (cmd === 'unbind') {
    const workspace = args.workspace;
    if (!workspace || workspace === true) {
      console.error('unbind requires --workspace <scopeKey>');
      process.exit(2);
    }
    printJson({ ok: true, ...adapter.unbindWorkspace(String(workspace)) });
    return;
  }
  if (cmd === 'status') {
    printJson({
      ok: true,
      status: adapter.getStatus(),
      workspaces: adapter.listViews().map((v) => ({
        workspaceScopeKey: v.workspaceScopeKey,
        stale: v.stale,
        snapshotId: v.snapshot.snapshot_id,
        capturedAt: v.snapshot.captured_at,
        lastSuccessAt: v.head.last_success_at,
        lifeTimeTokens: v.snapshot.summary.lifetimeTokens,
        pendingRevision: Boolean(v.pendingRevision)
      }))
    });
    return;
  }
  if (cmd === 'render') {
    if (!args.out || args.out === true) {
      console.error('render requires --out <html-file>');
      process.exit(2);
    }
    const outFile = path.resolve(String(args.out));
    const views = adapter.listViews();
    const model = buildDashboardModel(views, {
      generatedAt: new Date().toISOString()
    });
    const status = adapter.getStatus();
    if (status.lastErrorCategory) model.lastErrorCategory = status.lastErrorCategory;
    const html = renderHtml(model);
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, html, 'utf8');
    printJson({ ok: true, outFile, workspaceCount: model.workspaceCount, selectedWorkspaceKey: model.selectedWorkspaceKey });
    return;
  }
  if (cmd === 'sync') {
    const result = await adapter.sync({
      binary: args.binary && args.binary !== true ? path.resolve(String(args.binary)) : undefined
    });
    printJson(result);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  console.error(`Unknown command: ${cmd}`);
  process.exit(2);
}

main().catch((err) => {
  const category = err && err.category ? err.category : 'unknown';
  console.error(JSON.stringify({ ok: false, error: { category } }));
  process.exit(1);
});