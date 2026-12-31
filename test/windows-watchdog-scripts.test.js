// Static contract checks for the Windows tray watchdog scripts.
//
// The watchdog itself is exercised end to end by
// scripts/ops/windows/test-watchdog.ps1 on a Windows host. This test only pins
// the structure that must not silently disappear: the decision order, the
// upgrade guards, the pause flag path, and the scheduled-task wiring. It runs
// on every platform because it reads text, never PowerShell.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const dir = path.join(__dirname, "..", "scripts", "windows-watchdog");
const read = (name) => fs.readFileSync(path.join(dir, name), "utf8");

const watchdog = read("watchdog-tokentracker.ps1");
const install = read("install-watchdog.ps1");
const uninstall = read("uninstall-watchdog.ps1");
const harness = read("test-watchdog.ps1");
const readme = read("README.md");

test("watchdog keeps its guards in the documented order", () => {
  const order = [
    "reason=lock-busy",
    "reason=pause-flag",
    "reason=installer-running",
    "action=none missing-exe",
    "state=healthy",
    "state=zombie",
    "reason=backoff",
  ];
  let cursor = -1;
  for (const marker of order) {
    const at = watchdog.indexOf(marker);
    assert.ok(at > cursor, `${marker} must appear after the previous guard`);
    cursor = at;
  }
});

test("watchdog never stops the tray before proving it can start it", () => {
  const missingExe = watchdog.indexOf("action=none missing-exe");
  const stopProcess = watchdog.indexOf("Stop-Process");
  assert.ok(missingExe > 0, "missing-exe guard must exist");
  assert.ok(stopProcess > missingExe, "Stop-Process must only run after the exe check");
});

test("pause flag lives in the TokenTracker data directory", () => {
  assert.match(watchdog, /watchdog-pause/);
  assert.match(watchdog, /\$pauseFlag = Join-Path \$DataDir 'watchdog-pause'/);
});

test("installer guard covers setup, msiexec and iscc", () => {
  const match = watchdog.match(/InstallerProcessNames\s*=\s*@\(([^)]*)\)/);
  assert.ok(match, "InstallerProcessNames default must be declared");
  for (const name of ["TokenTracker-Setup", "msiexec", "iscc"]) {
    assert.ok(match[1].includes(name), `installer guard must include ${name}`);
  }
});

test("watchdog stays user scoped and side-effect free", () => {
  for (const banned of ["Invoke-Expression", "cmd.exe /c", "setx ", "netsh ", "reg add"]) {
    assert.equal(watchdog.includes(banned), false, `watchdog must not contain ${banned}`);
  }
  assert.match(watchdog, /\[System\.IO\.Path\]::GetFullPath\(\$AppExe\)/);
});

test("log rotation keeps one generation", () => {
  assert.match(watchdog, /LogMaxBytes/);
  assert.match(watchdog, /logPath\.old/);
});

test("install script wires an at-logon task that repeats every five minutes", () => {
  assert.match(install, /Register-ScheduledTask/);
  assert.match(install, /New-ScheduledTaskTrigger -AtLogOn/);
  assert.match(install, /RepetitionInterval/);
  assert.match(install, /MultipleInstances IgnoreNew/);
  assert.match(install, /RunLevel Limited/);
  assert.match(install, /LogonType Interactive/);
  assert.match(install, /-WindowStyle Hidden/);
  assert.match(install, /ExecutionPolicy Bypass/);
  assert.match(install, /Unregister-ScheduledTask/);
});

test("install copies the script out of the repo before registering it", () => {
  const copyAt = install.indexOf("Copy-Item");
  const registerAt = install.indexOf("Register-ScheduledTask");
  assert.ok(copyAt > 0 && registerAt > copyAt, "copy must precede registration");
  assert.match(install, /LOCALAPPDATA/);
});

test("uninstall removes the task and the copied script", () => {
  assert.match(uninstall, /Unregister-ScheduledTask/);
  assert.match(uninstall, /watchdog-tokentracker\.ps1/);
});

test("test harness covers every branch and the real restart opt-in", () => {
  for (const caseName of [
    "syntax-parse",
    "healthy",
    "pause-flag",
    "installer-guard",
    "lock-busy",
    "missing-exe",
    "dry-run",
    "backoff",
    "start-path",
    "zombie-restart",
    "log-rotate",
    "real-restart",
  ]) {
    assert.ok(harness.includes(`'${caseName}'`), `harness must define case ${caseName}`);
  }
});

test("README documents the pause flag and the upgrade sequence", () => {
  assert.match(readme, /watchdog-pause/);
  assert.match(readme, /升级/);
  assert.match(readme, /已知边界/);
});

