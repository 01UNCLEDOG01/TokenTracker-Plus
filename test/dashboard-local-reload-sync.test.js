const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const pagePath = path.join(__dirname, "..", "dashboard", "src", "pages", "DashboardPage.jsx");

test("local dashboard reload scans all local sources before refreshing usage snapshots", () => {
  const source = fs.readFileSync(pagePath, "utf8");
  assert.match(
    source,
    /triggerLocalSync\(\{\s*auto:\s*true,\s*background:\s*true,\s*allLocalSources:\s*true,?\s*\}\)/,
    "DMG page reloads should request the all-local background sync path",
  );
  assert.match(
    source,
    /localReloadSyncPromiseRef\.current[\s\S]*\.then\(\(\) => \{[\s\S]*refreshUsageStats(?:Ref\.current)?\(\)/,
    "usage endpoints should be re-read after the reload-triggered sync finishes",
  );
});

test("the native Windows view leaves startup scanning to the tray while keeping manual sync", () => {
  const source = fs.readFileSync(pagePath, "utf8");
  const reloadEffect = source.split("const localReloadSyncPromiseRef = useRef(null);", 2)[1]
    ?.split("}, [isLocalMode, mockEnabled, accountView]);", 1)[0];
  assert.match(reloadEffect, /if \([^\n]*ownsNativeAutomaticSync\(\)\) return undefined;[\s\S]*triggerLocalSync\(/);
  assert.match(source, /else if \(isLocalMode\) \{\s*await triggerLocalSync\(LOCAL_DASHBOARD_REFRESH_OPTIONS\)/);
});
