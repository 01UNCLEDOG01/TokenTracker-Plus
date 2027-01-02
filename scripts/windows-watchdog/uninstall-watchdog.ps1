<#
.SYNOPSIS
  Removes the TokenTracker tray watchdog scheduled task.

.DESCRIPTION
  Unregisters the task and deletes the copied scripts. The watchdog log is kept
  for audit unless -PurgeLogs is passed.
#>
[CmdletBinding()]
param(
  [string]$InstallDir = '',
  [string]$TaskName = 'TokenTracker Watchdog',
  [switch]$PurgeLogs
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($InstallDir)) {
  $InstallDir = Join-Path $env:LOCALAPPDATA 'TokenTracker\watchdog'
}

$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existing) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Write-Output ("unregistered=" + $TaskName)
} else {
  Write-Output ("not-registered=" + $TaskName)
}

$scriptTarget = Join-Path $InstallDir 'watchdog-tokentracker.ps1'
if (Test-Path -LiteralPath $scriptTarget) {
  Remove-Item -LiteralPath $scriptTarget -Force
  Write-Output ("removed=" + $scriptTarget)
}

$lockPath = Join-Path $InstallDir 'watchdog.lock'
if (Test-Path -LiteralPath $lockPath) {
  Remove-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue
}

if ($PurgeLogs) {
  foreach ($name in @('watchdog.log', 'watchdog.log.old', 'zombie-strikes.txt', 'launch-history.txt')) {
    $path = Join-Path $InstallDir $name
    if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force }
  }
  Write-Output 'logs-purged=true'
} else {
  Write-Output ("logs-kept=" + $InstallDir)
}
