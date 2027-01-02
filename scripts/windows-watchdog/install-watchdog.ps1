<#
.SYNOPSIS
  Installs the TokenTracker tray watchdog as a per-user scheduled task.

.DESCRIPTION
  Copies watchdog-tokentracker.ps1 into a stable user directory (so the task
  keeps working after the repo or a worktree is removed), then registers a task
  that runs at logon and repeats every five minutes.

  No administrator rights are required: the task runs as the current user with
  LogonType Interactive and RunLevel Limited, exactly like the tray itself.

  Re-running is safe. The previous task registration is replaced.
#>
[CmdletBinding()]
param(
  [string]$SourceDir = '',
  [string]$InstallDir = '',
  [string]$TaskName = 'TokenTracker Watchdog',
  [int]$RepetitionMinutes = 5,
  [string]$AppExe = 'D:\TokenTrackerPlus\app\TokenTracker.exe',
  [int]$Port = 17680,
  [switch]$SkipImmediateRun
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($SourceDir)) { $SourceDir = $PSScriptRoot }

if ([string]::IsNullOrWhiteSpace($InstallDir)) {
  $InstallDir = Join-Path $env:LOCALAPPDATA 'TokenTracker\watchdog'
}

$scriptSource = Join-Path $SourceDir 'watchdog-tokentracker.ps1'
if (-not (Test-Path -LiteralPath $scriptSource)) {
  throw "watchdog script not found: $scriptSource"
}

New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
$scriptTarget = Join-Path $InstallDir 'watchdog-tokentracker.ps1'
Copy-Item -LiteralPath $scriptSource -Destination $scriptTarget -Force

$shell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$actionArgs = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -AppExe "{1}" -Port {2}' -f $scriptTarget, $AppExe, $Port
$action = New-ScheduledTaskAction -Execute $shell -Argument $actionArgs

$currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$logonTrigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
$repeatTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
  -RepetitionInterval (New-TimeSpan -Minutes $RepetitionMinutes) `
  -RepetitionDuration (New-TimeSpan -Days 3650)
$logonTrigger.Repetition = $repeatTrigger.Repetition

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 5)

$principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Limited

$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existing) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
}

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger @($logonTrigger, $repeatTrigger) -Settings $settings -Principal $principal -Description 'Restarts TokenTracker tray when it is missing so local usage collection keeps running.' | Out-Null

$task = Get-ScheduledTask -TaskName $TaskName
$info = Get-ScheduledTaskInfo -TaskName $TaskName

Write-Output ("task=" + $task.TaskName)
Write-Output ("state=" + $task.State)
Write-Output ("script=" + $scriptTarget)
Write-Output ("app=" + $AppExe)
Write-Output ("port=" + $Port)
Write-Output ("repeatMinutes=" + $RepetitionMinutes)
Write-Output ("nextRun=" + $info.NextRunTime)

if (-not $SkipImmediateRun) {
  Start-ScheduledTask -TaskName $TaskName
  Start-Sleep -Seconds 3
  $info = Get-ScheduledTaskInfo -TaskName $TaskName
  Write-Output ("lastRun=" + $info.LastRunTime + " lastResult=" + $info.LastTaskResult)
}

$pauseFlag = Join-Path $env:LOCALAPPDATA 'TokenTracker\watchdog-pause'
Write-Output ("pauseFlag=" + $pauseFlag)
Write-Output 'installer guard: TokenTracker-Setup, msiexec and iscc are detected; the watchdog stays idle while any of them runs.'
