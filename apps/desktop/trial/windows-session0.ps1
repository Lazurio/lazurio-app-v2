# Verifies that the packaged Lazurio App on Windows refuses to run in non-interactive Session 0
# (for example an S4U scheduled task "run whether the user is logged on or not"): it logs an
# actionable message to logs\main.log and exits with code 1 instead of running invisibly or hanging.
# Intended for an isolated Windows CI runner where no other Lazurio App instance holds the data lock.
#
#   windows-session0.ps1 -App "apps/desktop/release/win-unpacked/Lazurio App.exe"
param(
  [Parameter(Mandatory = $true)][string]$App
)
$ErrorActionPreference = 'Stop'
$App = (Resolve-Path $App).Path

$suffix = Get-Random -Maximum 999999
$taskName = "LazurioAppSession0Trial-$suffix"
$work = Join-Path $env:PUBLIC "lazurio-session0-trial-$suffix"
$runnerScript = Join-Path $work 'run-in-session0.ps1'
$pidFile = Join-Path $work 'pids.txt'
$resultFile = Join-Path $work 'result.txt'
$resultTmp = Join-Path $work 'result.tmp'
$trialStartedAt = (Get-Date).AddSeconds(-2)

New-Item -ItemType Directory -Path $work | Out-Null

function Get-TrackedProcessTree([int[]]$RootPids, [datetime]$NotBefore) {
  $roots = @($RootPids | Where-Object { $_ -gt 0 } | Select-Object -Unique)
  if ($roots.Count -eq 0) { return @() }
  $all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
    $null -eq $_.CreationDate -or $_.CreationDate -ge $NotBefore
  })
  $byId = @{}
  $children = @{}
  foreach ($proc in $all) {
    $pidKey = [int]$proc.ProcessId
    $parentKey = [int]$proc.ParentProcessId
    $byId[$pidKey] = $proc
    if (-not $children.ContainsKey($parentKey)) {
      $children[$parentKey] = New-Object System.Collections.ArrayList
    }
    [void]$children[$parentKey].Add($proc)
  }
  $visited = New-Object 'System.Collections.Generic.HashSet[int]'
  $queue = New-Object 'System.Collections.Generic.Queue[int]'
  $found = New-Object System.Collections.ArrayList
  foreach ($rootPid in $roots) {
    if ($visited.Add($rootPid)) {
      $queue.Enqueue($rootPid)
      if ($byId.ContainsKey($rootPid)) {
        [void]$found.Add($byId[$rootPid])
      }
    }
  }
  while ($queue.Count -gt 0) {
    $current = $queue.Dequeue()
    if ($children.ContainsKey($current)) {
      foreach ($child in $children[$current]) {
        $childPid = [int]$child.ProcessId
        if ($visited.Add($childPid)) {
          $queue.Enqueue($childPid)
          [void]$found.Add($child)
        }
      }
    }
  }
  return @($found)
}

function Read-RecordedPids([string]$Path) {
  if (-not (Test-Path $Path)) { return @() }
  $result = New-Object System.Collections.ArrayList
  foreach ($line in @(Get-Content -Path $Path -ErrorAction SilentlyContinue)) {
    $trimmed = $line.Trim()
    if ($trimmed -match '^\d+$') {
      [void]$result.Add([int]$trimmed)
    }
  }
  return @($result)
}

$inner = @'
param(
  [string]$AppPath,
  [string]$PidFile,
  [string]$ResultTmp,
  [string]$ResultFile
)
$ErrorActionPreference = 'Stop'
Add-Content -Path $PidFile -Value $PID -Encoding utf8
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class SessionProbe {
  [DllImport("kernel32.dll")] public static extern uint GetCurrentProcessId();
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool ProcessIdToSessionId(uint pid, out uint sessionId);
  public static uint CurrentSessionId() {
    uint sid = 9999;
    ProcessIdToSessionId(GetCurrentProcessId(), out sid);
    return sid;
  }
}
"@
$sid = [SessionProbe]::CurrentSessionId()
$proc = Start-Process -FilePath $AppPath -PassThru
Add-Content -Path $PidFile -Value $proc.Id -Encoding utf8
$exited = $proc.WaitForExit(20000)
$code = if ($exited) { $proc.ExitCode } else { -1 }
if (-not $exited) {
  try { $proc.Kill() } catch {}
}
@(
  "sessionId=$sid"
  "runnerPid=$PID"
  "pid=$($proc.Id)"
  "timedOut=$(-not $exited)"
  "exitCode=$code"
  "appData=$env:APPDATA"
) | Set-Content -Path $ResultTmp -Encoding utf8
Move-Item -Path $ResultTmp -Destination $ResultFile -Force
'@
Set-Content -Path $runnerScript -Value $inner -Encoding utf8

$appPidInt = 0
$runnerPidInt = 0

try {
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $arg = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$runnerScript`" -AppPath `"$App`" -PidFile `"$pidFile`" -ResultTmp `"$resultTmp`" -ResultFile `"$resultFile`""
  $action = New-ScheduledTaskAction -Execute $psExe -Argument $arg
  $principal = New-ScheduledTaskPrincipal -UserId "$env:COMPUTERNAME\$env:USERNAME" -LogonType S4U
  Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Settings $settings -Force | Out-Null

  Start-ScheduledTask -TaskName $taskName

  $deadline = (Get-Date).AddSeconds(35)
  while (-not (Test-Path $resultFile) -and (Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 250
  }
  if (-not (Test-Path $resultFile)) {
    throw "S4U Session 0 task did not produce $resultFile within 35 s"
  }

  $raw = Get-Content -Path $resultFile
  Write-Host ($raw -join "`n")
  $fields = @{}
  foreach ($line in $raw) {
    $parts = $line -split '=', 2
    if ($parts.Length -eq 2) { $fields[$parts[0]] = $parts[1] }
  }
  if ($fields['pid'] -match '^\d+$') { $appPidInt = [int]$fields['pid'] }
  if ($fields['runnerPid'] -match '^\d+$') { $runnerPidInt = [int]$fields['runnerPid'] }

  if ($fields['sessionId'] -ne '0') {
    throw "Expected S4U task to run in Session 0, got sessionId=$($fields['sessionId'])"
  }
  if ($fields['timedOut'] -ne 'False') {
    throw "Lazurio App did not exit within 20 s in Session 0 (pid=$($fields['pid']))"
  }
  if ($fields['exitCode'] -ne '1') {
    throw "Expected exit code 1 in Session 0, got $($fields['exitCode'])"
  }

  $appPid = $fields['pid']
  $appData = $fields['appData']
  $logPath = Join-Path $appData 'Lazurio App\logs\main.log'
  if (-not (Test-Path $logPath)) {
    throw "Expected log file at $logPath"
  }

  $prefix = "[$appPid] "
  $allLines = @(Get-Content -Path $logPath)
  $pidLines = @($allLines | Where-Object { $_.StartsWith($prefix) })
  $joined = $pidLines -join "`n"
  Write-Host "--- main.log lines for PID $appPid ---"
  Write-Host $joined
  if ($pidLines.Count -eq 0) {
    Write-Host "--- main.log tail ---"
    Write-Host (($allLines | Select-Object -Last 20) -join "`n")
  }
  if ($joined -notmatch 'requires a signed-in interactive user session') {
    throw "main.log for PID $appPid did not state the interactive session requirement"
  }
  if ($joined -notmatch 'Start Lazurio App inside a signed-in user session instead\.') {
    throw "main.log for PID $appPid did not state what the operator should do"
  }

  Start-Sleep -Milliseconds 500
  $leftovers = @(Get-TrackedProcessTree -RootPids @($appPidInt) -NotBefore $trialStartedAt)
  if ($leftovers.Count -gt 0) {
    $names = ($leftovers | ForEach-Object { "$($_.Name)($($_.ProcessId))" }) -join ', '
    throw "Unexpected trial processes left running after Session 0 exit: $names"
  }

  Write-Host "Session 0 S4U start exited with code 1, logged guidance to main.log, and left no trial processes."
}
finally {
  Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
  $trackedRoots = @()
  $trackedRoots += Read-RecordedPids -Path $pidFile
  if ($runnerPidInt -gt 0) { $trackedRoots += $runnerPidInt }
  if ($appPidInt -gt 0) { $trackedRoots += $appPidInt }
  $remaining = @(Get-TrackedProcessTree -RootPids $trackedRoots -NotBefore $trialStartedAt)
  foreach ($proc in $remaining) {
    Stop-Process -Id ([int]$proc.ProcessId) -Force -ErrorAction SilentlyContinue
  }
  Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}

exit 0
