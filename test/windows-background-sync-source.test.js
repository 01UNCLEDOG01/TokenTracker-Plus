const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const repoRoot = path.join(__dirname, "..");

function read(relPath) {
  return fs.readFileSync(path.join(repoRoot, relPath), "utf8");
}

test("Windows background sync publishes through the authenticated local API", () => {
  const serverManager = read("TokenTrackerWin/ServerManager.cs");
  const publisher = read("TokenTrackerWin/LocalSyncPublisher.cs");
  const trayContext = read("TokenTrackerWin/TrayApplicationContext.cs");

  // Ten-minute cadence (2026-12-01): the wake-up scans the local sources
  // and pushes; the server enforces its own upload interval on top.
  assert.match(
    trayContext,
    /private const int BackgroundSyncIntervalMs = 10 \* 60 \* 1000;/,
  );
  assert.match(
    trayContext,
    /_syncTimer = new\(\)\s*\{\s*Interval\s*=\s*BackgroundSyncIntervalMs\s*\}/,
  );
  assert.match(trayContext, /_syncTimer\.Tick \+= \(_, _\) => TriggerBackgroundSync\(\)/);
  assert.match(
    serverManager,
    /public bool TriggerBackgroundSync\(\)[\s\S]*RunBackgroundSyncAsync\(cts\)/,
    "Windows timer sync should run asynchronously through the local API",
  );
  assert.match(
    serverManager,
    /new LocalSyncPublisher\(\s*LocalSyncHttp,\s*BaseUrl\s*\)\.PublishAsync\(/,
    "ServerManager should delegate the authenticated exchange to the tested publisher",
  );
  assert.match(publisher, /\/api\/local-auth/);
  assert.match(
    publisher,
    /HttpMethod\.Post[\s\S]*\/functions\/tokentracker-local-sync/,
  );
  assert.match(publisher, /x-tokentracker-local-auth/);
  assert.match(
    publisher,
    /"\{\\"auto\\":true,\\"background\\":true,\\"allLocalSources\\":true,\\"publishAccount\\":true,\\"nativeOnlyWsl\\":true,\\"reportCloudReceipt\\":true\}"/,
    "Windows background sync should request the device-bound receipt with its normal publishing flags",
  );
  assert.match(
    publisher,
    /LocalSyncRequestException[\s\S]*ResponseStatusCode[\s\S]*ReadErrorCode/,
    "A non-2xx local sync must preserve a safe status/code for diagnostics",
  );
  assert.match(
    serverManager,
    /TOKENTRACKER_CODEX_LOCAL_WORK[\s\S]*= "1"/,
    "The Windows shell should enable the local Codex Work watcher",
  );
  assert.match(
    serverManager,
    /LocalSyncHttp[\s\S]*UseProxy\s*=\s*false[\s\S]*Timeout\s*=\s*Timeout\.InfiniteTimeSpan/,
    "Background local sync must let the server own its complete budget and cancel on shutdown",
  );
  assert.match(serverManager, /SyncStarted\?\.Invoke\(\)/);
  assert.match(serverManager, /SyncCompleted\?\.Invoke\(\)/);
  assert.match(serverManager, /public void TriggerSync\(\)[\s\S]*StartDirectSync\(\)/);
  assert.match(
    serverManager,
    /var args = _manualSyncPending \? new\[\] \{ "sync", "--wait-for-lock" \} : new\[\] \{ "sync" \};[\s\S]*?StartTrackerProcess\([\s\S]*?\n\s*false,\s*args\)/,
    "Manual sync should remain the direct exhaustive sync path",
  );
});

test("Windows first background sync waits for dashboard data or a bounded fallback", () => {
  const trayContext = read("TokenTrackerWin/TrayApplicationContext.cs");
  const dashboardWindow = read("TokenTrackerWin/DashboardWindow.cs");

  assert.match(trayContext, /InitialSyncFallbackMs = 15_000;/);
  assert.match(trayContext, /_initialSyncTimer = new\(\)\s*\{\s*Interval = InitialSyncFallbackMs\s*\}/);
  assert.match(trayContext, /_initialSyncTimer\.Tick \+= \(_, _\) => RunInitialBackgroundSync\(\)/);
  assert.match(trayContext, /DashboardDataReady \+= RunInitialBackgroundSync/);
  assert.match(dashboardWindow, /if \(stage == "dashboard-data-ready" && IsWebViewActive\) DashboardDataReady\?\.Invoke\(\);/);
  assert.match(
    trayContext,
    /private void RunInitialBackgroundSync\(\)\s*\{[^}]*\|\| !_server\.TriggerBackgroundSync\(\)\) return;\s*_initialSyncTimer\.Stop\(\);\s*_syncTimer\.Start\(\);/,
    "Keep the first sync armed while busy, then resume the normal cadence after it starts",
  );
  assert.match(trayContext, /CloudUsageSyncRequested \+= ScheduleSignedInSync/);
  assert.match(trayContext, /private void ScheduleSignedInSync[\s\S]*?_initialSyncTimer\.Interval = SignedInSyncDelayMs;\s*_initialSyncTimer\.Start\(\);/);
  assert.match(dashboardWindow, /"getCloudUsageReceipt"[\s\S]*?CloudUsageExport\.PermitsSource[\s\S]*?PushCloudUsageReceipt\(\)/);
});
