'use strict';
// Contract checks for TokenTrackerBar Core Animation menu-bar icon playback
// (TT #1331 adaptation preserving all 7 TT-Plus styles, Reduce Motion, and
// Dynamic Island linkage).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { execFileSync } = require('node:child_process');
const os = require('node:os');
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
  assert.match(controller, /didChangeScreenParametersNotification/);

  // Guard against reintroducing the recursive applyCurrentState() call in updateStatsDisplay()
  const start = controller.indexOf('private func updateStatsDisplay()');
  assert.ok(start >= 0);
  const end = controller.indexOf('private func showIcon(', start);
  assert.ok(end > start);
  const body = controller.slice(start, end);
  assert.doesNotMatch(body, /animator\?\.applyCurrentState\(\)/);
});

test('MenuBarIconLayer refreshes snapshots on display geometry, appearance, pace, and detach (swiftc)', {
  skip: process.platform !== 'darwin' ? 'macOS-only AppKit/CoreAnimation behavioral check' : false,
}, () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-ca-multidisplay-'));
  try {
    const harnessPath = path.join(tmpDir, 'harness.swift');
    const binaryPath = path.join(tmpDir, 'harness');
    const prefsPath = path.join(root, 'TokenTrackerMac/TokenTrackerBar/TokenTrackerBar/Models/MenuBarDisplayPreferences.swift');
    const prefsSrc = fs.readFileSync(prefsPath, 'utf8');
    const planStart = prefsSrc.indexOf('struct MenuBarStatusItemMutationPlan');
    assert.ok(planStart >= 0, 'MenuBarStatusItemMutationPlan must exist');
    const planPath = path.join(tmpDir, 'plan.swift');
    fs.writeFileSync(planPath, `import AppKit\n${prefsSrc.slice(planStart)}`);

    fs.writeFileSync(harnessPath, `
import AppKit
import QuartzCore

func check(_ cond: Bool, _ msg: String) {
    if !cond {
        fputs("FAIL: \\(msg)\\n", stderr)
        exit(1)
    }
}

@main
struct MultiDisplayLayerHarness {
    @MainActor
    static func main() {
        let iconLayer = MenuBarIconLayer()
        let button = NSStatusBarButton(frame: NSRect(x: 0, y: 0, width: 64, height: 22))
        button.appearance = NSAppearance(named: .aqua)

        let f1 = NSImage(size: NSSize(width: 28, height: 18), flipped: false) { _ in
            NSColor.black.setFill()
            NSRect(x: 2, y: 2, width: 10, height: 10).fill()
            return true
        }
        f1.isTemplate = true
        let f2 = NSImage(size: NSSize(width: 28, height: 18), flipped: false) { _ in
            NSColor.black.setFill()
            NSRect(x: 8, y: 2, width: 10, height: 10).fill()
            return true
        }
        f2.isTemplate = true

        guard let slow = MenuBarIconLoop(frames: [f1, f2], interval: 0.5),
              let fast = MenuBarIconLoop(frames: [f1, f2], interval: 0.08) else {
            fatalError("expected valid loops")
        }

        // 1. Initial attach marks layerChanged=true so all displays capture snapshot.
        check(iconLayer.update(loop: slow, imageWidth: 50, in: button) == true, "initial attach must report changed")
        let sublayer = button.layer?.sublayers?.first
        check(sublayer != nil, "expected CALayer sublayer attached")
        let initialAnim = sublayer?.animation(forKey: "frames")
        check(initialAnim != nil, "expected CAKeyframeAnimation attached")
        let initialFrame = sublayer?.frame ?? .zero
        check(initialFrame == CGRect(x: 7, y: 2, width: 28, height: 18), "expected centered initial frame, got \\(initialFrame)")

        // 2. Unchanged steady-state tick reports false (zero redundant button.image write).
        check(iconLayer.update(loop: slow, imageWidth: 50, in: button) == false, "unchanged update must return false")

        // 3. Simulated secondary display geometry shift repositions layer cleanly and keeps animation alive.
        button.setFrameSize(NSSize(width: 80, height: 24))
        check(iconLayer.update(loop: slow, imageWidth: 50, in: button) == true, "bounds change must report changed for mirrored displays")
        check(sublayer?.frame == CGRect(x: 15, y: 3, width: 28, height: 18), "layer frame must re-center after bounds change")
        check(sublayer?.animation(forKey: "frames") != nil, "running animation must remain attached after geometry change")

        // 4. Light -> Dark appearance change re-rasterizes template mask and reports changed.
        button.appearance = NSAppearance(named: .darkAqua)
        check(iconLayer.update(loop: slow, imageWidth: 50, in: button) == true, "appearance switch must re-rasterize and report changed")

        // 5. Animation pace change reports changed.
        check(iconLayer.update(loop: fast, imageWidth: 50, in: button) == true, "pace change must report changed")

        // 6. Detach removes layer and clears retained CGImage contents.
        check(iconLayer.update(loop: nil, imageWidth: 50, in: button) == true, "detach must report changed")
        check(sublayer?.superlayer == nil, "layer must detach from host")
        check(sublayer?.contents == nil, "layer.contents must be cleared on detach")
        check(iconLayer.update(loop: nil, imageWidth: 50, in: button) == false, "repeated detach must return false")

        // 7. Mutation plan honors frozen popover length.
        let frozen = MenuBarStatusItemMutationPlan.evaluate(
            currentTitleIsEmpty: true,
            currentAttributedTitleIsEmpty: true,
            currentImagePositionIsImageOnly: true,
            currentLength: 64,
            targetLength: 80,
            canResizeStatusItem: false
        )
        check(!frozen.shouldSetLength, "frozen popover must not resize status item")
        print("MULTI_DISPLAY_CA_OK")
    }
}
`);
    execFileSync('swiftc', [
      harnessPath,
      planPath,
      path.join(root, 'TokenTrackerMac/TokenTrackerBar/TokenTrackerBar/Models/MenuBarIconLoop.swift'),
      path.join(root, 'TokenTrackerMac/TokenTrackerBar/TokenTrackerBar/Services/MenuBarIconLayer.swift'),
      '-o',
      binaryPath,
    ], { stdio: 'pipe' });
    const out = execFileSync(binaryPath, { encoding: 'utf8' });
    assert.match(out, /MULTI_DISPLAY_CA_OK/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
