'use strict';
// Contract checks for TokenTrackerBar Core Animation menu-bar icon playback
// (TT #1331 adaptation preserving all 7 TT-Plus styles, Reduce Motion, and
// Dynamic Island linkage).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('TokenTrackerBar registers MenuBarIconLoop and MenuBarIconLayer in Xcode project', () => {
  const pbx = read('TokenTrackerMac/TokenTrackerBar/TokenTrackerBar.xcodeproj/project.pbxproj');
  for (const name of ['MenuBarIconLoop.swift', 'MenuBarIconLayer.swift']) {
    const matches = pbx.match(new RegExp(name, 'g')) || [];
    assert.ok(matches.length >= 4, `${name} must appear in PBXBuildFile, PBXFileReference, PBXGroup, and Sources`);
  }
});

test('MenuBarIconLayer drives discrete CAKeyframeAnimation without per-frame button.image writes', () => {
  const layer = read('TokenTrackerMac/TokenTrackerBar/TokenTrackerBar/Services/MenuBarIconLayer.swift');
  assert.match(layer, /CAKeyframeAnimation\(keyPath:\s*"contents"\)/);
  assert.match(layer, /animation\.calculationMode\s*=\s*\.discrete/);
  assert.match(layer, /animation\.repeatCount\s*=\s*\.infinity/);
  assert.match(layer, /animation\.isRemovedOnCompletion\s*=\s*false/);
  assert.match(layer, /context\.imageInterpolation\s*=\s*\.none/);
  assert.match(layer, /appearance\.performAsCurrentDrawingAppearance/);
  assert.match(layer, /layer\.removeAllAnimations\(\)/);
  assert.match(layer, /layer\.removeFromSuperlayer\(\)/);
});

test('MenuBarAnimator preserves all 7 styles, Reduce Motion, and Dynamic Island frame callbacks', () => {
  const animator = read('TokenTrackerMac/TokenTrackerBar/TokenTrackerBar/Services/MenuBarAnimator.swift');
  for (const style of ['.static', '.clawd', '.cat', '.bot', '.pet', '.gengxu', '.yeacat']) {
    assert.ok(animator.includes(`case ${style}:`), `MenuBarAnimator must handle ${style}`);
  }
  assert.match(animator, /PetCharacter\.gengxu,\s*style:\s*\.gengxu/);
  assert.match(animator, /PetCharacter\.yeacat,\s*style:\s*\.yeacat/);
  assert.match(animator, /accessibilityDisplayShouldReduceMotion/);
  assert.match(animator, /var onIconChanged:/);
  assert.match(animator, /var onFrame:/);
  assert.match(animator, /var needsFrames:/);
  assert.match(animator, /if needsFrames\(\)\s*\{\s*scheduleFrame\(after:\s*0\)\s*\}/);
  assert.doesNotMatch(animator, /button\?\.image\s*=/);
});

test('StatusBarController uses mutation plan, appearance-aware caches, Reduce Motion observer, and avoids recursion', () => {
  const controller = read('TokenTrackerMac/TokenTrackerBar/TokenTrackerBar/Services/StatusBarController.swift');
  assert.match(controller, /accessibilityDisplayOptionsDidChangeNotification/);
  assert.match(controller, /DynamicIslandController\.enabledDefaultsKey/);
  assert.match(controller, /MenuBarStatusItemMutationPlan\.evaluate/);
  assert.match(controller, /statsTextCache:.*appearanceName:/);
  assert.match(controller, /compositeImageCache:.*appearanceName:/);
  assert.match(controller, /private func showIcon\(/);
  assert.match(controller, /observeButtonGeometry\(button\)/);

  // Guard against reintroducing the recursive applyCurrentState() call in updateStatsDisplay()
  const start = controller.indexOf('private func updateStatsDisplay()');
  assert.ok(start >= 0);
  const end = controller.indexOf('private func showIcon(', start);
  assert.ok(end > start);
  const body = controller.slice(start, end);
  assert.doesNotMatch(body, /animator\?\.applyCurrentState\(\)/);
});
