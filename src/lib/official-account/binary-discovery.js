'use strict';

const path = require('path');
const fs = require('fs');
const childProcess = require('child_process');
const { OfficialAccountError, ERROR_CATEGORIES } = require('./errors');

const VERSION_RE = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/;

function parseSemver(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(version || '');
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] || null
  };
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  for (const key of ['major', 'minor', 'patch']) {
    if (pa[key] !== pb[key]) return pa[key] < pb[key] ? -1 : 1;
  }
  if (pa.prerelease === pb.prerelease) return 0;
  if (pa.prerelease === null) return 1;
  if (pb.prerelease === null) return -1;
  return pa.prerelease < pb.prerelease ? -1 : 1;
}

function isExecutableFile(fsImpl, filePath) {
  try {
    const st = fsImpl.statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform !== 'win32') {
      fsImpl.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch (_) {
    return false;
  }
}

function listSubdirs(fsImpl, dir, pathImpl) {
  try {
    return fsImpl.readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => pathImpl.join(dir, d.name));
  } catch (_) {
    return [];
  }
}

function buildCandidates({ platform, env, homedir, fsImpl }) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const list = [];
  const push = (kind, filePath, source) => {
    if (!filePath) return;
    const normalized = p.normalize(filePath);
    if (list.some((c) => c.path === normalized)) return;
    list.push({ kind, path: normalized, source });
  };

  if (env.TOKENTRACKER_CODEX_BIN) {
    push('override', env.TOKENTRACKER_CODEX_BIN, 'env:TOKENTRACKER_CODEX_BIN');
  }

  const pathExts = platform === 'win32' ? ['.exe'] : [''];
  const pathVar = env.PATH || env.Path || '';
  const pathDirs = pathVar.split(p.delimiter).filter(Boolean);

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || p.join(homedir, 'AppData', 'Local');
    const appData = env.APPDATA || p.join(homedir, 'AppData', 'Roaming');

    // Desktop built-in Codex binaries: %LOCALAPPDATA%\OpenAI\Codex\bin\<build>\codex.exe
    const desktopBinRoot = p.join(localAppData, 'OpenAI', 'Codex', 'bin');
    const buildDirs = listSubdirs(fsImpl, desktopBinRoot, p).sort();
    for (const dir of buildDirs) {
      push('desktop-builtin', p.join(dir, 'codex.exe'), 'desktop-bin-dir');
    }
    // Some builds place the exe directly under the root.
    push('desktop-builtin', p.join(desktopBinRoot, 'codex.exe'), 'desktop-bin-dir');

    // npm global CLI: @openai/codex -> platform package vendor binary.
    const npmRoot = p.join(appData, 'npm', 'node_modules', '@openai', 'codex');
    push(
      'npm-cli',
      p.join(
        npmRoot,
        'node_modules',
        '@openai',
        'codex-win32-x64',
        'vendor',
        'x86_64-pc-windows-msvc',
        'bin',
        'codex.exe'
      ),
      'npm-global-vendor'
    );
    push('npm-cli', p.join(npmRoot, 'bin', 'codex.exe'), 'npm-global-bin');
    push(
      'npm-cli',
      p.join(homedir, 'AppData', 'Roaming', 'npm', 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe'),
      'npm-global-vendor-fallback'
    );

    for (const dir of pathDirs) {
      for (const ext of pathExts) {
        push('path', p.join(dir, `codex${ext}`), 'PATH');
      }
    }
  } else if (platform === 'darwin') {
    const desktopPaths = [
      '/Applications/Codex.app/Contents/Resources/codex',
      '/Applications/Codex.app/Contents/MacOS/codex',
      '/Applications/Codex.app/Contents/Resources/app.asar.unpacked/codex',
      p.join(homedir, 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex'),
      p.join(homedir, 'Applications', 'Codex.app', 'Contents', 'MacOS', 'codex'),
      // Official Codex desktop distribution also ships bundled inside ChatGPT.app
      // (codex-cli/CodexCLI.app). Keep it as a desktop candidate so "desktop"
      // preference and auto version ranking treat it like the standalone bundle.
      '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
      p.join(homedir, 'Applications', 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'CodexCLI.app', 'Contents', 'MacOS', 'codex')
    ];
    for (const p of desktopPaths) push('desktop-builtin', p, 'desktop-app-bundle');
    for (const dir of pathDirs) push('path', p.join(dir, 'codex'), 'PATH');
    push('npm-cli', '/usr/local/bin/codex', 'npm-global');
    push('npm-cli', '/opt/homebrew/bin/codex', 'npm-global');
  } else {
    for (const dir of pathDirs) push('path', p.join(dir, 'codex'), 'PATH');
  }
  return list;
}

function probeVersion(filePath, { spawnSyncImpl, platform }) {
  let result;
  try {
    result = spawnSyncImpl(filePath, ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch (_) {
    return { ok: false, version: null, error: ERROR_CATEGORIES.VERSION_PROBE_FAILED };
  }
  if (!result || result.error) {
    const cat = result && result.error && result.error.code === 'ENOENT'
      ? ERROR_CATEGORIES.CODEX_NOT_FOUND
      : ERROR_CATEGORIES.VERSION_PROBE_FAILED;
    return { ok: false, version: null, error: cat };
  }
  if (result.status !== 0) {
    return { ok: false, version: null, error: ERROR_CATEGORIES.VERSION_PROBE_FAILED };
  }
  const out = `${result.stdout || ''}`.slice(0, 400);
  const m = VERSION_RE.exec(out);
  if (!m) {
    return { ok: false, version: null, error: ERROR_CATEGORIES.VERSION_PROBE_FAILED };
  }
  return { ok: true, version: m[1], error: null };
}

function selectCandidate(candidates, preference) {
  const ok = candidates.filter((c) => c.ok);
  if (ok.length === 0) return null;
  if (preference === 'desktop') {
    return ok.find((c) => c.kind === 'desktop-builtin') || null;
  }
  if (preference === 'npm') {
    return ok.find((c) => c.kind === 'npm-cli') || null;
  }
  if (preference === 'path') {
    return ok.find((c) => c.kind === 'path') || null;
  }
  if (preference === 'override') {
    return ok.find((c) => c.kind === 'override') || null;
  }
  // auto: prefer stable over prerelease, then highest semver; npm/override wins ties.
  const sorted = ok.slice().sort((a, b) => {
    const pa = parseSemver(a.version);
    const pb = parseSemver(b.version);
    const aStable = pa && !pa.prerelease;
    const bStable = pb && !pb.prerelease;
    if (aStable !== bStable) return aStable ? -1 : 1;
    const cmp = compareSemver(b.version, a.version);
    if (cmp !== 0) return cmp;
    const rank = { override: 0, 'npm-cli': 1, 'desktop-builtin': 2, path: 3 };
    return (rank[a.kind] ?? 9) - (rank[b.kind] ?? 9);
  });
  return sorted[0];
}

/**
 * Read-only executable discovery. Never installs, upgrades or modifies Codex.
 */
function discoverCodexBinary(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const homedir = options.homedir || require('os').homedir();
  const fsImpl = options.fsImpl || fs;
  const spawnSyncImpl = options.spawnSyncImpl || childProcess.spawnSync;
  const preference = options.preference || 'auto';
  const explicitPath = options.overridePath || null;

  const candidates = [];
  if (explicitPath) {
    const exists = isExecutableFile(fsImpl, explicitPath);
    const probe = exists
      ? probeVersion(explicitPath, { spawnSyncImpl, platform })
      : { ok: false, version: null, error: ERROR_CATEGORIES.CODEX_NOT_FOUND };
    candidates.push({
      kind: 'override',
      path: path.normalize(explicitPath),
      source: 'explicit',
      exists,
      ...probe
    });
  }

  for (const cand of buildCandidates({ platform, env, homedir, fsImpl })) {
    if (explicitPath && cand.path === path.normalize(explicitPath)) continue;
    const exists = isExecutableFile(fsImpl, cand.path);
    let probe = { ok: false, version: null, error: ERROR_CATEGORIES.CODEX_NOT_FOUND };
    if (exists) probe = probeVersion(cand.path, { spawnSyncImpl, platform });
    candidates.push({ ...cand, exists, ...probe });
  }

  const selected = explicitPath
    ? (candidates.find((c) => c.kind === 'override' && c.ok) || null)
    : selectCandidate(candidates, preference);

  return {
    platform,
    preference,
    selected,
    candidates,
    found: Boolean(selected)
  };
}

function requireCodexBinary(options = {}) {
  const result = discoverCodexBinary(options);
  if (!result.selected) {
    throw new OfficialAccountError(ERROR_CATEGORIES.CODEX_NOT_FOUND, 'No usable Codex executable found');
  }
  return result;
}

module.exports = {
  VERSION_RE,
  parseSemver,
  compareSemver,
  buildCandidates,
  probeVersion,
  selectCandidate,
  discoverCodexBinary,
  requireCodexBinary
};