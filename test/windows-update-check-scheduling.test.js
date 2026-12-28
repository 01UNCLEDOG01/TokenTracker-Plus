const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const repoRoot = path.join(__dirname, "..");

function readSource(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8").replace(/\r\n/g, "\n");
}

test("Windows tray checks manually and requires confirmation for a signed update", () => {
  const source = readSource("TokenTrackerWin/TrayApplicationContext.cs");

  assert.match(
    source,
    /_updateChecker\.CheckAsync\(silent: false\)/,
    "the tray action must run an explicit foreground check",
  );
  assert.doesNotMatch(
    source,
    /_updateChecker\.CheckAsync\(silent: true\)/,
    "no launch or periodic silent check may run",
  );
  assert.doesNotMatch(source, /_updateCheckTimer/, "the periodic update timer must be gone");
  assert.match(source, /SignedWindowsUpdate\.PublicKey[\s\S]*?SignedWindowsUpdate\.IsInstalled/);
  assert.match(source, /if \(install == DialogResult\.Yes\)\s*await InstallSignedUpdateAsync/);
  assert.match(source, /await SignedWindowsUpdate\.DownloadAndLaunchAsync/);
});

test("UpdateChecker is a read-only upstream version check", () => {
  const source = readSource("TokenTrackerWin/UpdateChecker.cs");

  assert.match(source, /if \(silent\)/, "background checks must short-circuit");
  assert.match(source, /CheckOutcome\.Skipped/, "a skipped background check must be explicit");
  assert.match(source, /FetchLatestAsync/, "the checker must resolve the upstream release tag");
  assert.doesNotMatch(source, /DownloadAndInstallAsync/, "no install entry point may exist");
  assert.doesNotMatch(source, /ResumableDownloader/, "no installer downloader may exist");
  assert.doesNotMatch(source, /LaunchSilentInstaller/, "no silent installer launcher may exist");
  assert.doesNotMatch(source, /QuitRequested|IntegrityCheckFailed/, "no install hand-off events may exist");
});

test("app-update installer waits for the original tray before copying and uses success-only relaunch", () => {
  const source = readSource("TokenTrackerWin/installer/TokenTracker.iss");
  const program = readSource("TokenTrackerWin/Program.cs");
  const mutex = /SingleInstanceMutexName = "([^"]+)"/.exec(program)?.[1];
  assert.ok(mutex);
  assert.match(source, /function PrepareToInstall\(var NeedsRestart: Boolean\): String/);
  assert.ok(source.includes("CheckForMutexes('" + mutex + "')"));
  assert.match(source, /if not IsAppUpdate then\s+Exit;/);
  assert.match(source, /for Attempt := 1 to 120 do[\s\S]*Sleep\(250\);/);
  assert.match(source, /Result := CustomMessage\('UpdateWaitFailed'\)/);
  assert.match(source, /Filename:.*Flags: postinstall nowait skipifnotsilent; Check: IsAppUpdate/);
  assert.match(source, /if CurStep = ssDone then\s+UpdateCompleted := True;/);
  assert.match(source, /IsAppUpdate and not UpdateCompleted[\s\S]*?MsgBox\(/);
  assert.match(source, /BeforeInstall: MarkRelaunchAttempted/);
  assert.match(source, /procedure MarkRelaunchAttempted;\s*begin\s*RelaunchAttempted := True;\s*end;/);
  assert.match(source, /IsAppUpdate and UpdateCompleted and not RelaunchAttempted[\s\S]*?MsgBox\(CustomMessage\('UpdateNotRelaunched'\)/);
  assert.doesNotMatch(source, /UPDATECLEANUP|update-cleanup|UpdateCleanupArgument/i);
  assert.doesNotMatch(program, /UpdateDownloadReceipt/);
  assert.doesNotMatch(source, /taskkill|Stop-Process|TerminateProcess/i);
});
