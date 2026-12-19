# The update test from build N to N+1 on Windows (docs/adr/0005, point 9). It installs N for the
# current user, leaves a marker in the app's data folder, starts N, waits for N's log line that the
# update is ready, quits N as the tray's Quit does (a second start with --quit), checks that the
# quit installed nothing and left the app closed, replaces the downloaded installer in the updater's
# cache with other content under the same name, starts N again, and waits until electron-updater in
# that start has refused the forged file, downloaded N+1 again and run it (StartInstall.ts), and N+1,
# which the installer opens, has opened the key N sealed with DPAPI (KeystoreCheck.ts). The marker must survive. It then uninstalls the app, which removes the updater's cache and keeps the data
# folder. It stops only the processes it started, by their PIDs.
param(
  [Parameter(Mandatory)] [string]$InstallerN,
  [Parameter(Mandatory)] [string]$Feed,
  [Parameter(Mandatory)] [string]$ExpectedVersion,
  [int]$Port = 47123,
  [int]$TimeoutMinutes = 6
)
$ErrorActionPreference = 'Stop'
$log = Join-Path ([System.IO.Path]::GetTempPath()) 'lazurio-app-feed.log'
$server = Start-Process -FilePath (Get-Process -Id $PID).Path -PassThru -NoNewWindow `
  -RedirectStandardOutput $log `
  -ArgumentList @('-NoProfile', '-File', (Join-Path $PSScriptRoot 'serve-feed.ps1'), '-Root', $Feed, '-Port', $Port)

function Wait-Until([scriptblock]$Condition, [string]$What) {
  $deadline = (Get-Date).AddMinutes($TimeoutMinutes)
  while (-not (& $Condition)) {
    if ((Get-Date) -gt $deadline) {
      foreach ($file in @($log, (Join-Path ([System.IO.Path]::GetTempPath()) 'lazurio-app-n.log'), (Join-Path ([System.IO.Path]::GetTempPath()) 'lazurio-app-n.err'))) {
        if (Test-Path $file) { Get-Content $file | Write-Host }
      }
      throw "Timed out waiting until $What."
    }
    Start-Sleep -Seconds 2
  }
}

try {
  $install = Start-Process -FilePath $InstallerN -ArgumentList '/S' -Wait -PassThru
  if ($install.ExitCode -ne 0) { throw "The installer of N exited with $($install.ExitCode)." }
  # Where the installer put the app, as its uninstall entry says.
  $entry = Get-ChildItem -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall' |
    Get-ItemProperty | Where-Object { $_.DisplayName -like 'Lazurio*' } | Select-Object -First 1
  if ($null -eq $entry) { throw 'The installer of N left no uninstall entry for Lazurio.' }
  # electron-builder's entry names the app's executable in DisplayIcon ("<path>,0").
  $exe = ($entry.DisplayIcon -replace ',\d+$', '').Trim('"')
  if (-not $exe -or -not (Test-Path -LiteralPath $exe)) {
    $entry | Format-List | Out-String | Write-Host
    throw "The uninstall entry names no installed executable ($($entry.DisplayIcon))."
  }
  Write-Host "Installed: $exe"
  $before = (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion
  Write-Host "Installed N: $before"
  if ($before -like "$ExpectedVersion*") { throw "N already has the version of N+1." }

  # The data folder is fixed in code (main.ts, DATA_FOLDER).
  $data = Join-Path $env:APPDATA 'Lazurio App'
  New-Item -ItemType Directory -Force -Path $data | Out-Null
  $marker = Join-Path $data 'update-trial-marker.txt'
  Set-Content -LiteralPath $marker -Value 'kept'

  $appLog = Join-Path ([System.IO.Path]::GetTempPath()) 'lazurio-app-n.log'
  $app = Start-Process -FilePath $exe -PassThru -RedirectStandardOutput $appLog `
    -RedirectStandardError (Join-Path ([System.IO.Path]::GetTempPath()) 'lazurio-app-n.err')
  Write-Host "Started N, PID $($app.Id)"

  $check = Join-Path $data 'keystore-check.json'
  $checkIs = { param($Version, $Result)
    (Test-Path -LiteralPath $check) -and
      ((Get-Content -LiteralPath $check -Raw) -match ('"version":"' + [regex]::Escape($Version) + '","result":"' + $Result + '"')) }
  Wait-Until { & $checkIs '0.0.1' 'created' } 'N has sealed its check key'
  Write-Host 'N sealed its check key.'

  # Updates.ts logs this line once the update is downloaded, verified and ready to install.
  Wait-Until { (Test-Path -LiteralPath $appLog) -and (Select-String -LiteralPath $appLog -Pattern 'update ready' -Quiet) } 'N has the update ready'
  Write-Host 'N has N+1 ready.'

  # A closed window only hides the app in the notification area (Lifecycle.closeStep), so N quits
  # as with the tray's Quit: a second start with --quit asks the running app to quit, through
  # before-quit. On Windows a quit only quits; the ready update installs at the next start.
  Start-Process -FilePath $exe -ArgumentList '--quit' -Wait
  Wait-Until { $app.HasExited } 'N has exited'
  Start-Sleep -Seconds 20
  if (Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe }) {
    throw 'The app started by itself after a quit.'
  }
  $afterQuit = (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion
  if ($afterQuit -like "$ExpectedVersion*") { throw 'The quit installed the update; it should wait for the next start.' }
  Write-Host "The quit left the app closed and installed nothing ($afterQuit)."

  # A forged installer of the same name in the updater's cache: the start must never run it. Its
  # electron-updater checks the cached file against the feed's SHA-512, deletes it and downloads
  # N+1 again (DownloadedUpdateHelper), and only then installs.
  $pending = Join-Path $env:LOCALAPPDATA 'lazurio-app-updater\pending'
  $cached = Get-ChildItem -LiteralPath $pending -Filter '*.exe' | Select-Object -First 1
  if ($null -eq $cached) { throw "The updater's cache holds no downloaded installer." }
  Set-Content -LiteralPath $cached.FullName -Value 'a forged installer'
  Write-Host "Forged the cached installer $($cached.Name)."

  # The next start of N asks electron-updater, which installs N+1 before any window, and ends; the
  # installer opens N+1 by itself (--force-run).
  $startLog = Join-Path ([System.IO.Path]::GetTempPath()) 'lazurio-app-n-start.log'
  $startErr = Join-Path ([System.IO.Path]::GetTempPath()) 'lazurio-app-n-start.err'
  $startN = Start-Process -FilePath $exe -PassThru -RedirectStandardOutput $startLog -RedirectStandardError $startErr
  Write-Host "Started N again, PID $($startN.Id)"
  Wait-Until { $startN.HasExited } 'the start of N has ended for the installer'
  if (-not (Select-String -LiteralPath $startLog, $startErr -Pattern "Sha512 checksum doesn't match" -Quiet)) {
    Get-Content $startLog, $startErr | Write-Host
    throw 'The start did not refuse the forged installer.'
  }
  Write-Host 'The start refused the forged installer and downloaded N+1 again.'
  Wait-Until { ((Get-Item -LiteralPath $exe -ErrorAction SilentlyContinue).VersionInfo.ProductVersion) -like "$ExpectedVersion*" } 'N+1 is installed'
  Write-Host "Installed N+1: $((Get-Item -LiteralPath $exe).VersionInfo.ProductVersion)"
  Wait-Until { & $checkIs $ExpectedVersion 'opened' } 'N+1, opened by the installer, has opened the key N sealed'
  Write-Host 'N+1, opened by the installer, opened the key N sealed.'

  if (-not (Test-Path -LiteralPath $marker)) { throw 'The data folder lost its marker in the update.' }
  Write-Host 'The data folder kept its marker.'

  # A real uninstall removes the app, its entry and the updater's cache, and keeps the data folder
  # (build/installer.nsh). The uninstaller hands over to a copy of itself, so the test waits for
  # its entry to go rather than for the process.
  $cache = Join-Path $env:LOCALAPPDATA 'lazurio-app-updater'
  # electron-updater may already have tidied it; the uninstall must remove whatever is there.
  New-Item -ItemType Directory -Force -Path $cache | Out-Null
  Set-Content -LiteralPath (Join-Path $cache 'update-trial-leftover.txt') -Value 'leftover'
  $uninstall = Get-ChildItem -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall' |
    Get-ItemProperty | Where-Object { $_.DisplayName -like 'Lazurio*' } | Select-Object -First 1
  & cmd.exe /d /c $uninstall.QuietUninstallString | Write-Host
  Wait-Until { -not (Get-ChildItem -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall' |
      Get-ItemProperty | Where-Object { $_.DisplayName -like 'Lazurio*' }) } 'the uninstall entry is gone'
  Wait-Until { -not (Test-Path -LiteralPath $exe) } 'the app is gone'
  Wait-Until { -not (Test-Path -LiteralPath $cache) } "the updater's cache is gone"
  if (-not (Test-Path -LiteralPath $marker)) { throw 'The uninstall removed the data folder.' }
  Write-Host "The uninstall removed the app and the updater's cache and kept the data folder."
  Get-Content $log | Write-Host
} finally {
  if (-not $server.HasExited) { Stop-Process -Id $server.Id }
}
