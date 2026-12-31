<#
.SYNOPSIS
  Keeps the TokenTracker Windows tray process alive.

.DESCRIPTION
  Designed to run from a 5-minute scheduled task. The tray process is the only
  thing that scans local tool usage and uploads the queue, and it does not
  restart itself after a crash, a sign-out, or a failed wake. This watchdog
  only decides "healthy / skip / start" and logs every decision.

  Guards, in order:
    1. single instance lock      - overlapping task runs exit immediately
    2. pause flag                - upgrades and manual maintenance opt out
    3. installer running         - never launch while Setup/msiexec is active
    4. tracker alive + port open - healthy, nothing to do
    5. tracker alive, port dead  - zombie strikes, then one controlled restart
    6. crash-loop backoff        - repeated launches back off instead of storming

  Every path is explicit. Nothing here reads the PATH, evaluates strings, or
  writes outside the state directory.

.PARAMETER AppExe
  Full path to TokenTracker.exe. Defaults to the machine-wide install used on
  this host.

.PARAMETER AppArguments
  Arguments passed to the tray on launch. The installer registers the same
  "--startup" argument for logon autostart, so the watchdog reuses it.

.PARAMETER StateDir
  Directory for lock, state and log files. Defaults to <DataDir>\watchdog.

.PARAMETER AppProcessName
  Process name to look for. Defaults to the AppExe file name without extension.
  Exposed so tests can drive the start/backoff paths without touching the real
  tray.

.PARAMETER DryRun
  Decide and log, but never start or stop a process.
#>
[CmdletBinding()]
param(
  [string]$AppExe = 'D:\TokenTrackerPlus\app\TokenTracker.exe',
  [string]$AppArguments = '--startup',
  [string]$DataDir = (Join-Path $env:LOCALAPPDATA 'TokenTracker'),
  [int]$Port = 17680,
  [int]$StartTimeoutSeconds = 25,
  [string]$StateDir = '',
  [string]$AppProcessName = '',
  [string[]]$InstallerProcessNames = @('TokenTracker-Setup', 'msiexec', 'iscc'),
  [int]$ZombieStrikes = 3,
  [int]$ZombieMinAgeSeconds = 180,
  [int]$BackoffWindowMinutes = 10,
  [int]$BackoffLaunchLimit = 3,
  [int]$LogMaxBytes = 1048576,
  [switch]$DryRun
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($StateDir)) { $StateDir = Join-Path $DataDir 'watchdog' }
$AppExe = [System.IO.Path]::GetFullPath($AppExe)
if ([string]::IsNullOrWhiteSpace($AppProcessName)) {
  $AppProcessName = [System.IO.Path]::GetFileNameWithoutExtension($AppExe)
}

$pauseFlag = Join-Path $DataDir 'watchdog-pause'
$logPath = Join-Path $StateDir 'watchdog.log'
$lockPath = Join-Path $StateDir 'watchdog.lock'
$strikePath = Join-Path $StateDir 'zombie-strikes.txt'
$historyPath = Join-Path $StateDir 'launch-history.txt'

function Write-WatchdogLog {
  param([string]$Level, [string]$Message)

  try {
    if (-not (Test-Path -LiteralPath $StateDir)) {
      New-Item -ItemType Directory -Path $StateDir -Force | Out-Null
    }
    if ((Test-Path -LiteralPath $logPath) -and ((Get-Item -LiteralPath $logPath).Length -ge $LogMaxBytes)) {
      $old = "$logPath.old"
      if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Force }
      Move-Item -LiteralPath $logPath -Destination $old -Force
    }
    $line = '{0} pid={1} [{2}] {3}' -f (Get-Date).ToString('o'), $PID, $Level, $Message
    Add-Content -LiteralPath $logPath -Value $line -Encoding UTF8
  } catch {
    # Logging must never take the watchdog down; a scheduled task cannot show errors.
  }
}

function Test-TrackerPort {
  param([int]$PortNumber)
  $client = $null
  try {
    $client = New-Object System.Net.Sockets.TcpClient
    $async = $client.BeginConnect('127.0.0.1', $PortNumber, $null, $null)
    if ($async.AsyncWaitHandle.WaitOne(1500, $false)) {
      $client.EndConnect($async)
      return $true
    }
    return $false
  } catch {
    return $false
  } finally {
    if ($client) { $client.Dispose() }
  }
}

function Get-ZombieStrikes {
  if (-not (Test-Path -LiteralPath $strikePath)) { return 0 }
  $raw = Get-Content -LiteralPath $strikePath -Raw -ErrorAction SilentlyContinue
  if ($null -eq $raw) { return 0 }
  $value = 0
  if ([int]::TryParse(([string]$raw).Trim(), [ref]$value)) { return $value }
  return 0
}

function Set-ZombieStrikes {
  param([int]$Count)
  Set-Content -LiteralPath $strikePath -Value $Count -Encoding ASCII
}

function Get-RecentLaunches {
  param([int]$WindowMinutes)
  if (-not (Test-Path -LiteralPath $historyPath)) { return @() }
  $lines = @(Get-Content -LiteralPath $historyPath -ErrorAction SilentlyContinue)
  $cutoff = (Get-Date).AddMinutes(-1 * $WindowMinutes)
  $kept = @()
  foreach ($line in $lines) {
    if ([string]::IsNullOrWhiteSpace($line)) { continue }
    $t = [datetime]::MinValue
    if ([datetime]::TryParse(([string]$line).Trim(), [ref]$t) -and $t -ge $cutoff) {
      $kept += $t.ToString('o')
    }
  }
  return $kept
}

function Add-LaunchRecord {
  param([int]$WindowMinutes)
  $kept = @(Get-RecentLaunches -WindowMinutes $WindowMinutes)
  $kept += (Get-Date).ToString('o')
  Set-Content -LiteralPath $historyPath -Value $kept -Encoding ASCII
}

$lock = $null
try {
  if (-not (Test-Path -LiteralPath $StateDir)) {
    New-Item -ItemType Directory -Path $StateDir -Force | Out-Null
  }

  try {
    $lock = [System.IO.File]::Open($lockPath, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
  } catch {
    Write-WatchdogLog -Level 'skip' -Message 'reason=lock-busy'
    exit 0
  }

  if (Test-Path -LiteralPath $pauseFlag) {
    Write-WatchdogLog -Level 'skip' -Message "reason=pause-flag path=$pauseFlag"
    exit 0
  }

  $installer = $null
  foreach ($name in $InstallerProcessNames) {
    if ([string]::IsNullOrWhiteSpace($name)) { continue }
    $installer = Get-Process -Name $name -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($installer) { break }
  }
  if ($installer) {
    Write-WatchdogLog -Level 'skip' -Message ("reason=installer-running name=" + $installer.ProcessName)
    exit 0
  }

  # A missing executable is a hard error: never stop or start anything below
  # this point if the target cannot be launched, otherwise a zombie restart
  # would leave the tray dead with nothing to bring it back.
  if (-not (Test-Path -LiteralPath $AppExe -PathType Leaf)) {
    Write-WatchdogLog -Level 'error' -Message ("action=none missing-exe path=" + $AppExe)
    exit 1
  }

  $running = @(Get-Process -Name $AppProcessName -ErrorAction SilentlyContinue)
  if ($running.Count -gt 0) {
    $portOpen = Test-TrackerPort -PortNumber $Port
    if ($portOpen) {
      if ((Get-ZombieStrikes) -ne 0) { Set-ZombieStrikes -Count 0 }
      Write-WatchdogLog -Level 'ok' -Message ("state=healthy instances=" + $running.Count + " port=" + $Port)
      exit 0
    }

    $oldest = ($running | Sort-Object StartTime | Select-Object -First 1)
    $ageSeconds = 0
    try { $ageSeconds = [int]((Get-Date) - $oldest.StartTime).TotalSeconds } catch { $ageSeconds = 0 }
    if ($ageSeconds -lt $ZombieMinAgeSeconds) {
      Write-WatchdogLog -Level 'ok' -Message ("state=starting-skip instances=" + $running.Count + " ageSeconds=" + $ageSeconds)
      exit 0
    }

    $strikes = (Get-ZombieStrikes) + 1
    if ($strikes -lt $ZombieStrikes) {
      Set-ZombieStrikes -Count $strikes
      Write-WatchdogLog -Level 'warn' -Message ("state=zombie strikes=" + $strikes + "/" + $ZombieStrikes + " port=" + $Port)
      exit 0
    }

    Set-ZombieStrikes -Count 0
    if ($DryRun) {
      Write-WatchdogLog -Level 'dryrun' -Message ("action=restart-zombie instances=" + $running.Count)
      exit 0
    }
    foreach ($proc in $running) {
      try { Stop-Process -Id $proc.Id -Force -ErrorAction Stop } catch {
        Write-WatchdogLog -Level 'error' -Message ("action=restart-zombie-failed id=" + $proc.Id + " err=" + $_.Exception.Message)
        exit 1
      }
    }
    Write-WatchdogLog -Level 'warn' -Message ("action=restart-zombie stopped=" + $running.Count)
  }

  $recent = @(Get-RecentLaunches -WindowMinutes $BackoffWindowMinutes)
  if ($recent.Count -ge $BackoffLaunchLimit) {
    Write-WatchdogLog -Level 'skip' -Message ("reason=backoff launches=" + $recent.Count + " windowMinutes=" + $BackoffWindowMinutes)
    exit 0
  }

  if ($DryRun) {
    Write-WatchdogLog -Level 'dryrun' -Message ("action=would-start exe=" + $AppExe + " args=" + $AppArguments)
    exit 0
  }

  # Launch exactly the way the installer's logon autostart does: no window
  # style override, so the tray behaves the same whether it was started by the
  # user's logon entry or by this watchdog.
  try {
    if ([string]::IsNullOrWhiteSpace($AppArguments)) {
      $started = Start-Process -FilePath $AppExe -PassThru
    } else {
      $started = Start-Process -FilePath $AppExe -ArgumentList $AppArguments -PassThru
    }
  } catch {
    Write-WatchdogLog -Level 'error' -Message ("action=start-failed err=" + $_.Exception.Message)
    exit 1
  }

  Add-LaunchRecord -WindowMinutes $BackoffWindowMinutes

  $launchAt = Get-Date
  $deadline = $launchAt.AddSeconds($StartTimeoutSeconds)
  $portUp = $false
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 1
    if (Test-TrackerPort -PortNumber $Port) { $portUp = $true; break }
  }

  if ($portUp) {
    Write-WatchdogLog -Level 'ok' -Message ("action=started pid=" + $started.Id + " port=" + $Port + " waitedSeconds=" + [int]((Get-Date) - $launchAt).TotalSeconds)
    exit 0
  }

  Write-WatchdogLog -Level 'warn' -Message ("action=started-port-closed pid=" + $started.Id + " timeoutSeconds=" + $StartTimeoutSeconds)
  exit 0
} finally {
  if ($lock) { $lock.Dispose() }
}
