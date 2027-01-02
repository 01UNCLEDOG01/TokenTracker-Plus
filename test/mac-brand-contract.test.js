'use strict';
// Native brand contract. The Nectarlet research branch may rebrand what people
// read inside the app, but the installed identity — bundle id, .app name,
// CFBundleName, data directory, signing identity, update channel — must keep to
// the shipped V1.65 line. This test pins both halves: no user-visible shell
// string may hardcode the old name, and the identity fields must stay as they
// were shipped.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const SHELL_FILES = [
  'TokenTrackerMac/Sources/StatusItemController.swift',
  'TokenTrackerMac/Sources/WebViewWindows.swift',
  'TokenTrackerMac/Sources/QuotaWidgetHost.swift',
  'TokenTrackerMac/Sources/PetPanel.swift',
];

test('the shown name lives in one constant', () => {
  const brand = read('TokenTrackerMac/Sources/NativeBrand.swift');
  assert.match(brand, /static let name = "拾蜜 Nectarlet"/);
  assert.match(brand, /static func about\(/);
  assert.match(brand, /static func quitTitle\(\)/);
});

test('no shell surface hardcodes the shipped product name', () => {
  for (const file of SHELL_FILES) {
    const source = read(file);
    const literals = [...source.matchAll(/"[^"\n]*TokenTracker Plus[^"\n]*"/g)].map((m) => m[0]);
    assert.deepEqual(literals, [], file + ' still hardcodes the shipped name: ' + literals.join(', '));
  }
});

test('window title, tooltip, About and quit read the constant', () => {
  assert.match(read('TokenTrackerMac/Sources/WebViewWindows.swift'), /window\.title = NativeBrand\.name/);
  const status = read('TokenTrackerMac/Sources/StatusItemController.swift');
  assert.match(status, /button\.toolTip = NativeBrand\.name/);
  assert.match(status, /NativeBrand\.about\(updateChecker\.currentVersion\)/);
  assert.match(status, /NativeBrand\.quitTitle\(\)/);
});

test('installed identity stays that of the shipped app', () => {
  const plist = read('TokenTrackerMac/TokenTrackerBar/TokenTrackerBar/Info.plist');
  assert.match(plist, /<key>CFBundleDisplayName<\/key>\s*<string>TokenTracker Plus<\/string>/);
  assert.match(plist, /<key>CFBundleName<\/key>\s*<string>\$\(PRODUCT_NAME\)<\/string>/);
  assert.match(plist, /<key>CFBundleIdentifier<\/key>\s*<string>\$\(PRODUCT_BUNDLE_IDENTIFIER\)<\/string>/);
  // Paths and defaults keys keep the shipped prefix; rebranding must not move
  // anyone's data or orphan their update channel.
  assert.match(read('TokenTrackerMac/Sources/Diag.swift'), /appendingPathComponent\("TokenTrackerPlus"/);
  assert.match(read('TokenTrackerMac/Sources/UpdateChecker.swift'), /01UNCLEDOG01\/TokenTracker-Plus/);
});
