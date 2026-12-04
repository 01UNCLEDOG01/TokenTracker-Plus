const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const repoRoot = path.join(__dirname, "..");

function read(relPath) {
  return fs.readFileSync(path.join(repoRoot, relPath), "utf8");
}

test("Windows background and manual sync keep separate execution paths", () => {
  const serverManager = read("TokenTrackerWin/ServerManager.cs");
  const publisher = read("TokenTrackerWin/LocalSyncPublisher.cs");
  const trayContext = read("TokenTrackerWin/TrayApplicationContext.cs");

  // The cadence is a contract: the tray wakes up every ten minutes to scan
  // the local sources and push. It was five minutes before 2026-12-01; every
  // cycle is a full local scan (measured ~51s on this machine) and it evicts
  // the cross-device aggregate cache on the cloud, so a shorter cadence only
  // burns CPU and makes the account view colder. The cross-device view can
  // therefore lag up to ~15 minutes; the local view stays live.
  assert.match(
    trayContext,
    /private const int BackgroundSyncIntervalMs = 10 \* 60 \* 1000;/,
    "Windows tray background sync timer should be a 10-minute cadence",
  );
  assert.match(
    trayContext,
    /_syncTimer = new\(\)\s*\{\s*Interval\s*=\s*BackgroundSyncIntervalMs\s*\}/,
    "Windows tray background sync timer should use the shared cadence constant",
  );
  assert.match(
    trayContext,
    /_syncTimer\.Tick \+= \(_, _\) => TriggerBackgroundSync\(\)/,
    "Windows timer tick should route through TriggerBackgroundSync",
  );
  assert.match(
    trayContext,
    /if \(status == ServerManager\.ServerStatus\.Running\)\s*\{[^}]*_initialSyncTimer\.Start\(\);\s*\}/,
    "Windows server start must arm the first-sync fallback without collecting immediately",
  );
  assert.match(
    serverManager,
    /public bool TriggerBackgroundSync\(\)[\s\S]*RunBackgroundSyncAsync\(cts\)/,
    "Windows background sync should select the asynchronous local API path",
  );
  assert.match(
    serverManager,
    /new LocalSyncPublisher\(\s*LocalSyncHttp,\s*BaseUrl\s*\)\.PublishAsync\(/,
    "Windows background sync should authenticate before posting all background flags",
  );
  assert.match(
    publisher,
    /\/api\/local-auth/,
    "The extracted publisher should own the authenticated background request",
  );
  assert.match(publisher, /\/functions\/tokentracker-local-sync/);
  assert.match(publisher, /nativeOnlyWsl/);
  const backgroundMethod = serverManager.match(
    /public bool TriggerBackgroundSync\(\)[\s\S]*?\n    \}\r?\n\r?\n    private bool StartDirectSync/,
  )?.[0];
  assert.ok(backgroundMethod, "background sync method should remain discoverable");
  assert.doesNotMatch(
    backgroundMethod,
    /StartDirectSync\(\)/,
    "Windows background sync must not launch a second direct tracker process",
  );
  assert.match(
    serverManager,
    /public void TriggerSync\(\)[\s\S]*StartDirectSync\(\)/,
    "Manual sync should keep the direct tracker process path",
  );
  assert.match(
    serverManager,
    /var args = _manualSyncPending \? new\[\] \{ "sync", "--wait-for-lock" \} : new\[\] \{ "sync" \};[\s\S]*?StartTrackerProcess\([\s\S]*?\n\s*false,\s*args\)/,
    "Queued manual sync should wait for the file lock, and both manual paths must preserve the user's WSL mode",
  );
  assert.match(
    serverManager,
    /if \(forceNativeOnlyWslMode\)[\s\S]*psi\.Environment\["TOKENTRACKER_WSL_MODE"\]\s*=\s*"native-only";/,
    "The child launcher should retain the explicit WSL environment hook for authorized paths",
  );
  assert.match(
    serverManager,
    /args\.Length\s*>\s*0[\s\S]*TOKENTRACKER_NATIVE_SYNC_OWNER[\s\S]*"windows-host"/,
    "The Windows host must disable the embedded server's duplicate fallback timer",
  );
  assert.match(serverManager, /StartTrackerProcess\(\s*nodePath,\s*entryPath,\s*false,\s*"serve"/);
});
