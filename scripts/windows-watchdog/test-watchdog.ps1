<#
.SYNOPSIS
  Sandbox and optional real-machine test matrix for watchdog-tokentracker.ps1.

.DESCRIPTION
  Each case runs the watchdog in a throwaway state directory so nothing touches
  the installed log. Launch/stop branches are driven with a private stub process
  (a copied powershell.exe renamed ttwstub.exe) so no user application is
  touched. Cases cover every branch the scheduled task can take:

    syntax-parse, healthy, pause-flag, installer-guard, lock-busy,
    missing-exe, dry-run, backoff, start-path, zombie-restart, log-rotate

  -IncludeRealRestart additionally stops the real tray and verifies the watchdog
  brings it back with the dashboard answering again.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\ops\windows\test-watchdog.ps1 -IncludeRealRestart
#>
[CmdletBinding()]
param(
  [string]$Script = '',
  [string]$Root = '',
  [string]$AppExeReal = 'D:\TokenTrackerPlus\app\TokenTracker.exe',
  [int]$RealPort = 17680,
  [switch]$IncludeRealRestart
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($Script)) {
  $Script = Join-Path $PSScriptRoot 'watchdog-tokentracker.ps1'
}
if (-not (Test-Path -LiteralPath $Script)) { throw "watchdog script not found: $Script" }

if ([string]::IsNullOrWhiteSpace($Root)) {
  $Root = Join-Path $env:TEMP ('tt-watchdog-test-' + [guid]::NewGuid().ToString('N'))
}
New-Item -ItemType Directory -Path $Root -Force | Out-Null

$ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$stubDir = Join-Path $Root 'stub'
New-Item -ItemType Directory -Path $stubDir -Force | Out-Null
$stubExe = Join-Path $stubDir 'ttwstub.exe'
Copy-Item -LiteralPath $ps -Destination $stubExe -Force
$stubArgs = '-NoProfile -Command Start-Sleep 300'
$stubName = 'ttwstub'

$results = New-Object System.Collections.ArrayList
$createdStubs = New-Object System.Collections.ArrayList

function Stop-Stubs {
  Get-Process -Name $stubName -ErrorAction SilentlyContinue | ForEach-Object {
    try { Stop-Process -Id $_.Id -Force -ErrorAction Stop } catch { }
  }
}

function Invoke-Case {
  param(
    [string]$Name,
    [hashtable]$Params,
    [string]$ExpectLog,
    [int]$ExpectExit = 0
  )

  $state = Join-Path $Root ($Name + '\state')
  $data = Join-Path $Root ($Name + '\data')
  New-Item -ItemType Directory -Path $state, $data -Force | Out-Null

  $argList = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $Script,
    '-StateDir', $state, '-DataDir', $data)
  foreach ($key in $Params.Keys) {
    $value = $Params[$key]
    if ($value -is [switch] -or $value -is [bool]) {
      if ($value) { $argList += ('-' + $key) }
      continue
    }
    if ($value -is [array]) {
      $argList += ('-' + $key)
      $argList += ($value -join ',')
      continue
    }
    if ($null -eq $value) { continue }
    $argList += ('-' + $key)
    $argList += [string]$value
  }

  $output = & $ps @argList 2>&1
  $code = $LASTEXITCODE
  $logPath = Join-Path $state 'watchdog.log'
  $log = if (Test-Path -LiteralPath $logPath) { Get-Content -LiteralPath $logPath -Raw } else { '' }

  $ok = $true
  $notes = @()
  if ($code -ne $ExpectExit) { $ok = $false; $notes += ("exit=" + $code + " expected=" + $ExpectExit) }
  if ($ExpectLog -and ($log -notlike ("*" + $ExpectLog + "*"))) { $ok = $false; $notes += ("log missing '" + $ExpectLog + "'") }
  if (-not $ok -and $output) { $notes += ("output=" + (($output | Select-Object -First 2) -join ' | ')) }

  $null = $results.Add([pscustomobject]@{
    case = $Name
    ok = $ok
    detail = ($notes -join '; ')
    state = $state
    data = $data
    log = $log
  })
  return $results[$results.Count - 1]
}

try {
  Write-Output ("root=" + $Root)
  Write-Output ('script=' + $Script)

  # 0. Syntax parse of every script in this folder.
  $parseErrors = @()
  foreach ($file in Get-ChildItem -LiteralPath $PSScriptRoot -Filter '*.ps1' -File) {
    $tokens = $null; $errors = $null
    [System.Management.Automation.Language.Parser]::ParseFile($file.FullName, [ref]$tokens, [ref]$errors) | Out-Null
    if ($errors -and $errors.Count -gt 0) { $parseErrors += ($file.Name + ': ' + $errors[0].Message) }
  }
  $null = $results.Add([pscustomobject]@{
    case = 'syntax-parse'
    ok = ($parseErrors.Count -eq 0)
    detail = ($parseErrors -join '; ')
    state = ''; data = ''; log = ''
  })

  # 1. Healthy: real tray is running and the dashboard port answers.
  $null = Invoke-Case -Name 'healthy' -Params @{ AppExe = $AppExeReal; Port = $RealPort } -ExpectLog 'state=healthy'

  # 2. Pause flag stops every action.
  $pauseState = Join-Path $Root 'pause-flag\state'
  $pauseData = Join-Path $Root 'pause-flag\data'
  New-Item -ItemType Directory -Path $pauseState, $pauseData -Force | Out-Null
  Set-Content -LiteralPath (Join-Path $pauseData 'watchdog-pause') -Value 'maintenance' -Encoding ASCII
  $null = & $ps -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $Script -StateDir $pauseState -DataDir $pauseData -AppExe $AppExeReal -Port $RealPort
  $pauseCode = $LASTEXITCODE
  $pauseLog = Get-Content -LiteralPath (Join-Path $pauseState 'watchdog.log') -Raw
  $null = $results.Add([pscustomobject]@{
    case = 'pause-flag'
    ok = ($pauseCode -eq 0) -and ($pauseLog -like '*reason=pause-flag*')
    detail = if ($pauseCode -eq 0) { '' } else { 'exit=' + $pauseCode }
    state = $pauseState; data = $pauseData; log = $pauseLog
  })

  # 3. Installer guard: a process from the installer list is alive.
  $null = Invoke-Case -Name 'installer-guard' -Params @{ AppExe = $AppExeReal; Port = $RealPort; InstallerProcessNames = @('explorer') } -ExpectLog 'reason=installer-running'

  # 4. Lock contention: the lock file is already held exclusively.
  $lockState = Join-Path $Root 'lock-busy\state'
  $lockData = Join-Path $Root 'lock-busy\data'
  New-Item -ItemType Directory -Path $lockState, $lockData -Force | Out-Null
  $held = [System.IO.File]::Open((Join-Path $lockState 'watchdog.lock'), [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
  try {
    $null = & $ps -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $Script -StateDir $lockState -DataDir $lockData -AppExe $AppExeReal -Port $RealPort
    $lockCode = $LASTEXITCODE
  } finally {
    $held.Dispose()
  }
  $lockLog = Get-Content -LiteralPath (Join-Path $lockState 'watchdog.log') -Raw
  $null = $results.Add([pscustomobject]@{
    case = 'lock-busy'
    ok = ($lockCode -eq 0) -and ($lockLog -like '*reason=lock-busy*')
    detail = if ($lockCode -eq 0) { '' } else { 'exit=' + $lockCode }
    state = $lockState; data = $lockData; log = $lockLog
  })

  # 5. Missing executable is an error, and nothing may be stopped first.
  $null = Invoke-Case -Name 'missing-exe' -Params @{ AppExe = (Join-Path $stubDir 'ttwstub-missing.exe'); AppProcessName = $stubName; Port = $RealPort } -ExpectLog 'action=none missing-exe' -ExpectExit 1

  # 6. Dry run never launches anything.
  Stop-Stubs
  $null = Invoke-Case -Name 'dry-run' -Params @{ AppExe = $stubExe; AppProcessName = $stubName; AppArguments = $stubArgs; Port = 59997; DryRun = $true } -ExpectLog 'action=would-start'
  $results[$results.Count - 1].ok = $results[$results.Count - 1].ok -and (@(Get-Process -Name $stubName -ErrorAction SilentlyContinue).Count -eq 0)

  # 7. Backoff: three recent launches suppress another start.
  Stop-Stubs
  $backState = Join-Path $Root 'backoff\state'
  $backData = Join-Path $Root 'backoff\data'
  New-Item -ItemType Directory -Path $backState, $backData -Force | Out-Null
  $stamps = @((Get-Date).AddMinutes(-4).ToString('o'), (Get-Date).AddMinutes(-3).ToString('o'), (Get-Date).AddMinutes(-2).ToString('o'))
  Set-Content -LiteralPath (Join-Path $backState 'launch-history.txt') -Value $stamps -Encoding ASCII
  $null = & $ps -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $Script -StateDir $backState -DataDir $backData -AppExe $stubExe -AppProcessName $stubName -AppArguments $stubArgs -Port 59997
  $backCode = $LASTEXITCODE
  $backLog = Get-Content -LiteralPath (Join-Path $backState 'watchdog.log') -Raw
  $null = $results.Add([pscustomobject]@{
    case = 'backoff'
    ok = ($backCode -eq 0) -and ($backLog -like '*reason=backoff*') -and (@(Get-Process -Name $stubName -ErrorAction SilentlyContinue).Count -eq 0)
    detail = if ($backCode -eq 0) { '' } else { 'exit=' + $backCode }
    state = $backState; data = $backData; log = $backLog
  })

  # 8. Start path: a real launch happens, the port never answers, warning logged.
  Stop-Stubs
  $null = Invoke-Case -Name 'start-path' -Params @{ AppExe = $stubExe; AppProcessName = $stubName; AppArguments = $stubArgs; Port = 59997; StartTimeoutSeconds = 3 } -ExpectLog 'action=started-port-closed'
  $results[$results.Count - 1].ok = $results[$results.Count - 1].ok -and (@(Get-Process -Name $stubName -ErrorAction SilentlyContinue).Count -gt 0)
  Stop-Stubs

  # 9. Zombie restart: process alive, port dead, strike threshold reached.
  Stop-Stubs
  $zombieState = Join-Path $Root 'zombie\state'
  $zombieData = Join-Path $Root 'zombie\data'
  New-Item -ItemType Directory -Path $zombieState, $zombieData -Force | Out-Null
  Set-Content -LiteralPath (Join-Path $zombieState 'zombie-strikes.txt') -Value '2' -Encoding ASCII
  $victim = Start-Process -FilePath $stubExe -ArgumentList $stubArgs -PassThru -WindowStyle Minimized
  $null = $createdStubs.Add($victim.Id)
  Start-Sleep -Milliseconds 900
  $null = & $ps -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $Script -StateDir $zombieState -DataDir $zombieData -AppExe $stubExe -AppProcessName $stubName -AppArguments $stubArgs -Port 59997 -ZombieStrikes 3 -ZombieMinAgeSeconds 0 -StartTimeoutSeconds 2
  $zombieCode = $LASTEXITCODE
  Start-Sleep -Milliseconds 700
  $victimAlive = $null -ne (Get-Process -Id $victim.Id -ErrorAction SilentlyContinue)
  $newStub = @(Get-Process -Name $stubName -ErrorAction SilentlyContinue | Where-Object { $_.Id -ne $victim.Id }).Count -gt 0
  $zombieLog = Get-Content -LiteralPath (Join-Path $zombieState 'watchdog.log') -Raw
  $null = $results.Add([pscustomobject]@{
    case = 'zombie-restart'
    ok = ($zombieCode -eq 0) -and ($zombieLog -like '*action=restart-zombie*') -and (-not $victimAlive) -and $newStub
    detail = ('victimAlive=' + $victimAlive + ' relaunched=' + $newStub)
    state = $zombieState; data = $zombieData; log = $zombieLog
  })
  Stop-Stubs

  # 10. Log rotation: an oversized log is rolled before the next write.
  $rotState = Join-Path $Root 'log-rotate\state'
  $rotData = Join-Path $Root 'log-rotate\data'
  New-Item -ItemType Directory -Path $rotState, $rotData -Force | Out-Null
  $bigContent = (('x' * 1023) + "`n") * 1100
  Set-Content -LiteralPath (Join-Path $rotState 'watchdog.log') -Value $bigContent -Encoding ASCII -NoNewline
  $null = & $ps -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $Script -StateDir $rotState -DataDir $rotData -AppExe $AppExeReal -Port $RealPort
  $rotSize = (Get-Item -LiteralPath (Join-Path $rotState 'watchdog.log')).Length
  $rotOld = Test-Path -LiteralPath (Join-Path $rotState 'watchdog.log.old')
  $null = $results.Add([pscustomobject]@{
    case = 'log-rotate'
    ok = ($rotSize -lt 1048576) -and $rotOld
    detail = ('size=' + $rotSize + ' old=' + $rotOld)
    state = $rotState; data = $rotData; log = ''
  })

  # 11. Installer quoting: register the task from a directory whose path has a
  # space, then let the scheduler run it once and confirm it reports success.
  $instDir = Join-Path $Root 'space dir\watchdog'
  $testTask = 'TokenTracker Watchdog Test'
  $installOut = & $ps -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'install-watchdog.ps1') -InstallDir $instDir -TaskName $testTask -AppExe $AppExeReal -Port $RealPort -SkipImmediateRun 2>&1
  $instCode = $LASTEXITCODE
  $task = Get-ScheduledTask -TaskName $testTask -ErrorAction SilentlyContinue
  $taskArgs = if ($task) { [string]$task.Actions[0].Arguments } else { '' }
  $quoted = $taskArgs -like '*-File "*space dir*"*'
  $copied = Test-Path -LiteralPath (Join-Path $instDir 'watchdog-tokentracker.ps1')
  $ranOk = $false
  if ($task) {
    Start-ScheduledTask -TaskName $testTask
    Start-Sleep -Seconds 6
    $taskInfo = Get-ScheduledTaskInfo -TaskName $testTask
    $ranOk = ($taskInfo.LastTaskResult -eq 0)
    Unregister-ScheduledTask -TaskName $testTask -Confirm:$false
  }
  $null = $results.Add([pscustomobject]@{
    case = 'install-quoting'
    ok = ($instCode -eq 0) -and $quoted -and $copied -and $ranOk
    detail = ('exit=' + $instCode + ' quoted=' + $quoted + ' copied=' + $copied + ' taskResult0=' + $ranOk)
    state = $instDir; data = ''; log = (($installOut | Select-Object -First 3) -join ' | ')
  })

  # 12. Real restart, opt-in: stop the tray and let the watchdog bring it back.
  if ($IncludeRealRestart) {
    $realState = Join-Path $Root 'real-restart\state'
    $realData = Join-Path $Root 'real-restart\data'
    New-Item -ItemType Directory -Path $realState, $realData -Force | Out-Null
    foreach ($p in @(Get-Process -Name TokenTracker -ErrorAction SilentlyContinue)) {
      try { Stop-Process -Id $p.Id -Force -ErrorAction Stop } catch { }
    }
    Start-Sleep -Seconds 2
    $gone = @(Get-Process -Name TokenTracker -ErrorAction SilentlyContinue).Count -eq 0
    $null = & $ps -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $Script -StateDir $realState -DataDir $realData -AppExe $AppExeReal -Port $RealPort -StartTimeoutSeconds 45
    $realCode = $LASTEXITCODE
    $back = @(Get-Process -Name TokenTracker -ErrorAction SilentlyContinue).Count -gt 0
    $dashboard = $false
    try {
      $resp = Invoke-WebRequest -Uri ('http://127.0.0.1:' + $RealPort + '/') -UseBasicParsing -TimeoutSec 15
      $dashboard = ($resp.StatusCode -eq 200)
    } catch { $dashboard = $false }
    $realLog = Get-Content -LiteralPath (Join-Path $realState 'watchdog.log') -Raw
    $null = $results.Add([pscustomobject]@{
      case = 'real-restart'
      ok = $gone -and ($realCode -eq 0) -and $back -and $dashboard -and ($realLog -like '*action=started*')
      detail = ('goneFirst=' + $gone + ' trayBack=' + $back + ' dashboard=' + $dashboard)
      state = $realState; data = $realData; log = $realLog
    })
  }

  Write-Output ''
  Write-Output 'case                         result  detail'
  $failed = 0
  foreach ($r in $results) {
    if (-not $r.ok) { $failed++ }
    $status = if ($r.ok) { 'PASS' } else { 'FAIL' }
    Write-Output ('{0,-28} {1,-7} {2}' -f $r.case, $status, $r.detail)
  }
  Write-Output ''
  Write-Output ('cases=' + $results.Count + ' failed=' + $failed)
  Write-Output ('logsRoot=' + $Root)

  if ($failed -gt 0) { exit 1 }
  exit 0
} finally {
  foreach ($id in $createdStubs) {
    try { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue } catch { }
  }
  Stop-Stubs
}
