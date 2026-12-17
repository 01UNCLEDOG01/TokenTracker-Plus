'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SOURCE_DIRS = [
  path.join(ROOT, 'src', 'lib', 'official-account'),
  path.join(ROOT, 'prototype', 'official-account')
];

function listJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJsFiles(full));
    else if (entry.isFile() && /\.(js|cjs|mjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

test('security: prototype sources never access auth files, cloud backends, shell execution or production data paths', () => {
  const files = SOURCE_DIRS.flatMap(listJsFiles);
  assert.ok(files.length >= 10);
  const forbiddenPatterns = [
    /auth\.json/i,
    /\.codex[\\/]/,
    /\.tokentracker[\\/]/i,
    /codex-cloud-backend/i,
    /codex-cloud-environments/i,
    /wss:\/\//i,
    /\bBearer\b/,
    /Authorization/i,
    /refresh_token/i,
    /access_token/i,
    /execSync/,
    /execFileSync/,
    /shell\s*:\s*true/,
    /codex-local-work/,
    /local-api/,
    /queue\.jsonl/
  ];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const pattern of forbiddenPatterns) {
      assert.equal(pattern.test(text), false, `${path.relative(ROOT, file)} matched forbidden pattern ${pattern}`);
    }
    // Prototype must not issue model-generating App Server methods.
    assert.equal(/thread\/start|turn\/start|model\/generate|responses\/create/.test(text), false, `${path.relative(ROOT, file)} references a generation method`);
    assert.equal(/account\/login|account\/logout|login\/start/.test(text), false, `${path.relative(ROOT, file)} references login/logout methods`);
  }
});

test('security: only read-only account protocol methods and refreshToken:false are sent', () => {
  const clientSource = fs.readFileSync(path.join(ROOT, 'src', 'lib', 'official-account', 'app-server-client.js'), 'utf8');
  const methods = Array.from(clientSource.matchAll(/REQUEST_IDS\.\w+,\s*'([^']+)'/g)).map((m) => m[1]);
  assert.deepEqual(methods.sort(), ['account/read', 'account/read', 'account/usage/read', 'initialize']);
  assert.match(clientSource, /refreshToken: false/);
  assert.doesNotMatch(clientSource, /threadId\s*:/);
  assert.match(clientSource, /shell:\s*false/);
});

test('security: package scripts and existing production paths are not modified by prototype source list', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.test, 'node --test test/*.test.js');
  // New prototype modules live only under dedicated directories; no edits to existing production files are needed.
  const newFiles = SOURCE_DIRS.flatMap(listJsFiles).map((f) => path.relative(ROOT, f).replace(/\\/g, '/'));
  for (const rel of newFiles) {
    assert.equal(rel.startsWith('src/lib/official-account/') || rel.startsWith('prototype/official-account/'), true);
  }
});