param(
  [ValidateSet('Preflight','VerifyProtocol','Rollback','Migrate','Install','Overwrite','Verify','VerifyUpdate','Uninstall','Window','Close')]
  [string]$Action, [string]$Root, [string]$Installer, [string]$Report, [int]$Sidecar,
  [ValidateSet('HKCU','HKLM')][string]$Scope = 'HKCU',
  [ValidateSet('Clean','DeepLink','Update','MissingOwner')][string]$Fixture = 'Clean',
  [ValidateSet('Transient','Persistent')][string]$ExecutableLock,
  [switch]$ReadOnlyExecutable,
  [ValidateRange(0, 15000)][int]$CleanupTimeoutMs = 15000
)
$ErrorActionPreference = 'Stop'
$exe = Join-Path $Root 'OpenTV.exe'
$uninstaller = Join-Path $Root 'Uninstall OpenTV.exe'
# UUID.v5(appId, electron-builder's NSIS namespace)
$appId = 'io.opentv.desktop'
$schemes = 'opendesign-tv', 'opentv-update'
$key = 'Software\3d1622a2-7a0f-5bac-b20c-f582dcad5040'
$brand = Get-Content -LiteralPath (Join-Path $PSScriptRoot '../../shared/brand.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$displayNames = $brand.legacy.displayNames
if ($env:OPENTV_API_ENV -eq 'test' -or $env:OPENTV_UPDATE_CHANNEL -eq 'test') {
  $appId = 'io.opentv.desktop.candidate'
  $schemes = 'opendesign-tv-candidate', 'opentv-update-candidate'
  $key = 'Software\2ab22c32-2d01-5c91-b44c-95da1bdf6c17'
  $displayNames += $brand.legacy.candidateDisplayNames
}
$names = '^(' + (($displayNames | ForEach-Object { [regex]::Escape($_) }) -join '|') + ')( \(\d+\))?$'
function Get-Installs([string[]]$Hives = @('HKCU:', 'HKLM:')) {
  foreach ($hive in $Hives) {
    $parent = "$hive\Software\Microsoft\Windows\CurrentVersion\Uninstall"
    if (!(Test-Path -LiteralPath $parent)) { continue }
    Get-ItemProperty "$parent\*" |
      Where-Object { $_.DisplayName -match $names -or $_.UninstallString -like '*\Uninstall OpenTV.exe*' }
  }
}
function Get-Links([string]$Folder) {
  Get-ChildItem -LiteralPath ([Environment]::GetFolderPath($Folder)) -Filter '*.lnk' -Recurse |
    Where-Object { $_.BaseName -match $names }
}
function Assert-Protocols($Executable, $Hive, $Preserved = @{}) {
  $expected = '"' + $Executable + '" -- "%1"'
  $other = if ($Hive -eq 'HKCU') { 'HKLM' } else { 'HKCU' }
  foreach ($scheme in $schemes) {
    $shadow = "${other}:\Software\Classes\$scheme"
    $effective = $expected
    if ($Preserved.ContainsKey($scheme)) {
      $effective = $Preserved[$scheme]
      if ((Get-Item -LiteralPath "$shadow\shell\open\command").GetValue('') -cne $effective) {
        throw "Changed $scheme protocol in $other"
      }
    } elseif (Test-Path -LiteralPath $shadow) {
      throw "Stale $scheme protocol in $other"
    }
    $base = "${Hive}:\Software\Classes\$scheme"
    if ((Get-ItemPropertyValue -LiteralPath $base -Name 'URL Protocol') -ne '' -or
        (Get-Item -LiteralPath "$base\shell\open\command").GetValue('') -ne $expected) {
      throw "Wrong $scheme protocol command in $Hive"
    }
    if ((Get-Item -LiteralPath "Registry::HKEY_CLASSES_ROOT\$scheme\shell\open\command").GetValue('') -ne $effective) {
      throw "Wrong $scheme protocol command in HKCR"
    }
  }
}
if ($Action -eq 'VerifyProtocol') { Assert-Protocols $exe $Scope; return }
function Get-Residue([Collections.Generic.List[string]]$Failures, [switch]$IncludeFiles) {
  function Read-Location($Label, [scriptblock]$Probe) {
    try { & $Probe } catch {
      $message = $_.Exception.Message.Replace($Root, 'install-directory', [StringComparison]::OrdinalIgnoreCase)
      if ($env:USERPROFILE) { $message = $message.Replace($env:USERPROFILE, 'user-profile', [StringComparison]::OrdinalIgnoreCase) }
      $Failures.Add("$Label ($message)")
      "$Label/enumeration-failed"
    }
  }
  foreach ($hive in 'HKCU', 'HKLM') {
    foreach ($scheme in $schemes) {
      Read-Location "$hive/protocol/$scheme" {
        if (Test-Path "${hive}:\Software\Classes\$scheme") { $Label }
      }
    }
    Read-Location "$hive/$key" { if (Test-Path "${hive}:\$key") { $Label } }
    Read-Location "$hive/uninstall-entry" {
      Get-Installs "${hive}:" | ForEach-Object { $Label }
    }
  }
  foreach ($folder in 'DesktopDirectory', 'Programs') {
    Read-Location $folder { Get-Links $folder | ForEach-Object { "$folder/$($_.Name)" } }
  }
  $directory = Read-Location 'install-directory' { if (Test-Path -LiteralPath $Root) { $Label } }
  if ($directory) { $directory }
  Read-Location 'OpenTV' {
    # A wildcard returns no matches without suppressing process enumeration errors.
    Get-Process -Name 'OpenTV*' | Where-Object ProcessName -eq 'OpenTV' | ForEach-Object { "OpenTV PID $($_.Id)" }
  }
  if ($IncludeFiles -and $directory) {
    Read-Location 'install-directory/contents' {
      # Bound the log even if the entire installation survived.
      Get-ChildItem -LiteralPath $Root -Force -Recurse -ErrorAction Stop |
        Select-Object -First 25 | ForEach-Object {
          'install-directory/' + [IO.Path]::GetRelativePath($Root, $_.FullName).Replace('\', '/')
        }
    }
  }
}
function Assert-Clean([switch]$AfterUninstall) {
  $timer = [Diagnostics.Stopwatch]::StartNew()
  $failures = [Collections.Generic.List[string]]::new()
  do {
    $retry = $AfterUninstall -and $timer.ElapsedMilliseconds -lt $CleanupTimeoutMs
    $failures.Clear()
    $remaining = @(Get-Residue $failures -IncludeFiles:(!$retry))
    if ($AfterUninstall -and !$record.initialResidue.Count) { $record.initialResidue = $remaining }
    if (!$remaining.Count -or !$retry) { break }
    $delay = [Math]::Min(100L, $CleanupTimeoutMs - $timer.ElapsedMilliseconds)
    if ($delay -gt 0) { Start-Sleep -Milliseconds $delay }
  } while ($true)
  if ($AfterUninstall) {
    $record.cleanupWaitMs = $timer.ElapsedMilliseconds
    $record.residue = $remaining
  }
  if ($remaining.Count) {
    $details = ($remaining + $failures.ToArray()) -join ', '
    throw "Expected a clean disposable Windows user, found $details"
  }
}
function Assert-Installed {
  $entries = @(Get-Installs)
  if ($entries.Count -ne 1 -or !$entries[0].UninstallString.StartsWith('"' + $uninstaller + '"') -or
      (Get-ItemPropertyValue "HKCU:\$key" InstallLocation) -ne $Root -or !(Test-Path $exe) -or
      !(Test-Path $uninstaller)) { throw 'Wrong install location, files or uninstall entry count' }
  # WScript.Shell can replace non-ANSI characters in TargetPath with question marks.
  # Read the Unicode target through the Shell Link automation interface.
  $shell = New-Object -ComObject Shell.Application
  foreach ($folder in 'DesktopDirectory', 'Programs') {
    $links = @(Get-Links $folder)
    if ($links.Count -ne 1) { throw "Expected one shortcut in $folder, found $($links.Count)" }
    $item = $shell.NameSpace($links[0].DirectoryName).ParseName($links[0].Name)
    $target = $item.GetLink.Path
    if ($target -ne $exe) { throw "Wrong shortcut in $folder, expected '$exe', got '$target'" }
  }
  # Get-StartApps depends on an interactive shell and a refreshed Start cache.
  if (Get-Command Get-StartApps -ErrorAction SilentlyContinue) {
    $apps = @(Get-StartApps | Where-Object { $_.Name -match $names })
    if ($apps.Count -gt 0 -and ($apps.Count -ne 1 -or $apps[0].AppID -ne $appId)) {
      throw 'Unexpected Start AppUserModelID'
    }
    if (!$apps.Count) { Write-Warning 'Get-StartApps has not indexed the shortcut' }
  }
}
function Wait-LockTestUninstaller($Process, $Record) {
  if ($Process.WaitForExit(15000)) { return }
  $Record.lockTimeout = $true
  # Target only the process tree of the copy started by this test.
  try {
    if (!$Process.HasExited) { $Process.Kill($true) }
  } catch {
    if (!$Process.HasExited) { Write-Warning "Failed to stop uninstaller tree: $_" }
  }
  if (!$Process.WaitForExit(5000)) { throw 'Uninstaller exceeded lock test deadline and did not stop' }
  throw 'Uninstaller exceeded lock test deadline'
}
if ($Action -eq 'Preflight') { Assert-Clean; return }
# Opt-in only. Run each case on a fresh VM snapshot with the same elevated user.
if ($Action -eq 'Migrate') {
  if ($env:OPENTV_DISPOSABLE_USER -ne '1' -or !$IsWindows -or
      !([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Migration requires an elevated disposable Windows user'
  }
  if (!(Test-Path -LiteralPath $Installer -PathType Leaf)) { throw 'Missing test installer' }
  Assert-Clean
  $machine = Join-Path $env:ProgramFiles ("OpenTV migration " + [guid]::NewGuid())
  $preserved = @{}
  if ($Fixture -eq 'MissingOwner') {
    # Orphaned commands without InstallLocation or an uninstaller to infer it from.
    foreach ($scheme in $schemes) {
      $base = "HKCU:\Software\Classes\$scheme"
      New-Item -Path "$base\shell\open\command" -Force | Out-Null
      Set-ItemProperty -LiteralPath $base -Name 'URL Protocol' -Value ''
      $preserved[$scheme] = '"' + $exe + '" -- "%1"'
    }
  } else {
    $userInstall = Start-Process -FilePath $Installer -ArgumentList "/S /currentuser /D=$Root" -Wait -PassThru
    if ($userInstall.ExitCode -ne 0) { throw 'Per-user install failed' }
    Assert-Installed
    Assert-Protocols $exe HKCU
    if ($Fixture -eq 'DeepLink') { $preserved[$schemes[0]] = '"' + $exe + '" -- "%1" --extra' }
    if ($Fixture -eq 'Update') { $preserved[$schemes[1]] = '"' + (Join-Path $Root 'Other.exe') + '" -- "%1"' }
  }
  foreach ($scheme in $preserved.Keys) {
    Set-Item -LiteralPath "HKCU:\Software\Classes\$scheme\shell\open\command" -Value $preserved[$scheme]
  }
  $install = Start-Process -FilePath $Installer -ArgumentList "/S /allusers /D=$machine" -Wait -PassThru
  $newExe = Join-Path $machine 'OpenTV.exe'
  if ($install.ExitCode -ne 0 -or !(Test-Path $newExe) -or (Test-Path $exe) -or
      (Get-ItemPropertyValue "HKLM:\$key" InstallLocation) -ne $machine) { throw 'Scope switch failed' }
  Assert-Protocols $newExe HKLM $preserved
  Write-Output "Verified $Fixture migration to $machine. Restore the VM snapshot after inspection."
  return
}
if ($Action -eq 'VerifyUpdate') {
  # ProductVersion can change before NSIS finishes extracting and registering.
  if (!$Installer) { throw 'Missing staged update path' }
  if (Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq $Installer }) {
    throw 'Staged installer is still running'
  }
  foreach ($file in 'app.asar', 'app-server/server/index.mjs', 'app-server/media/ffmpeg.exe') {
    if (!(Test-Path -LiteralPath (Join-Path $Root "resources/$file"))) { throw 'Update has incomplete resources' }
  }
}
if ($Action -in 'Verify','VerifyUpdate') { Assert-Installed; return }
if ($Action -in 'Window','Close') {
  $parentId = (Get-CimInstance Win32_Process -Filter "ProcessId=$Sidecar").ParentProcessId
  $app = Get-Process -Id $parentId
  if ($app.Path -ne $exe -or !$app.MainWindowHandle.ToInt64()) { throw 'Expected relaunched main window' }
  if ($Action -eq 'Close' -and !$app.CloseMainWindow()) { throw 'Close failed' }
  return
}

if ($ExecutableLock -or $ReadOnlyExecutable) {
  if ($Action -ne 'Uninstall' -or $env:OPENTV_DISPOSABLE_USER -ne '1') {
    throw 'Executable tests require Uninstall on a disposable Windows user'
  }
  Assert-Installed
  Assert-Protocols $exe HKCU
}
if ($Action -eq 'Rollback' -and $env:OPENTV_DISPOSABLE_USER -ne '1') {
  throw 'Rollback requires a disposable Windows user'
}
$dir = Join-Path (Split-Path $Root) ('临时 files ' + [guid]::NewGuid().ToString('N').Substring(0,8))
$log = Join-Path $Report 'nsis.jsonl'
$drive = (Get-Item -LiteralPath (Split-Path $Root)).PSDrive.Name
$record = [ordered]@{ action = $Action; writable = $false; freeBytes = (Get-PSDrive -Name $drive).Free }
if ($Action -eq 'Uninstall') {
  $record.initialResidue = @()
  $record.cleanupWaitMs = 0
  $record.residue = @()
}
$created = $null
try {
  $created = New-Item -ItemType Directory -Path $dir
  $env:TEMP = $env:TMP = $dir
  $env:OPENTV_NSIS_DIAGNOSTICS = '1'
  Set-Content -LiteralPath (Join-Path $dir 'probe') -Value 'ok'
  $record.writable = $true
  $argsLine = '/S /currentuser'
  if ($Action -eq 'Install') { $argsLine += " /D=$Root" } # /D must be last and unquoted.
  if ($Action -in 'Uninstall','Rollback') {
    # Run the copy directly so we wait for the real exit status, not the self-copy stub.
    $Installer = Join-Path $dir 'Uninstall OpenTV.exe'
    Copy-Item -LiteralPath $uninstaller -Destination $Installer
    if ($Action -eq 'Rollback') {
      Assert-Installed
      Assert-Protocols $exe HKCU
      $argsLine = '/S /KEEP_APP_DATA /currentuser --updated'
    }
    $argsLine += " _?=$Root" # NSIS consumes the entire unquoted remainder.
  }
  # Hold an installed file without delete sharing through one real uninstaller
  # attempt. Do not retry, just as when cancelling the outer installer's prompt.
  $lock = $null
  try {
    if ($Action -eq 'Rollback') {
      $lock = [IO.File]::Open((Join-Path $Root 'resources/app.asar'), 'Open', 'Read', 'Read')
    }
    if ($ReadOnlyExecutable) {
      (Get-Item -LiteralPath $exe).IsReadOnly = $true
      $attributes = [IO.File]::GetAttributes($exe)
      if (!($attributes -band [IO.FileAttributes]::ReadOnly)) { throw 'Failed to set read-only attribute' }
      $record.readOnlyExecutable = $true
    }
    if ($ExecutableLock) {
      # Allow cleanup-cli to run, but deny FILE_SHARE_DELETE. Start the hold
      # interval on the first failed delete so slow startup cannot hide a bug.
      $record.executableLock = $ExecutableLock
      $lock = [IO.File]::Open($exe, 'Open', 'Read', 'ReadWrite')
      $process = Start-Process -FilePath $Installer -ArgumentList $argsLine -PassThru
      $timer = [Diagnostics.Stopwatch]::StartNew()
      while (!$process.HasExited -and $timer.Elapsed.TotalSeconds -lt 45) {
        $stages = Get-ChildItem -LiteralPath $dir -Filter '*.opentv-stage' |
          ForEach-Object { Get-Content -Raw -LiteralPath $_.FullName }
        if ('executable-busy' -in $stages) { break }
        Start-Sleep -Milliseconds 50
      }
      if ($ExecutableLock -eq 'Transient') {
        Start-Sleep -Seconds 3
        $lock.Dispose()
        $lock = $null
      }
      Wait-LockTestUninstaller $process $record
    } else {
      $process = Start-Process -FilePath $Installer -ArgumentList $argsLine -Wait -PassThru
    }
    $record.exit = $process.ExitCode
  } finally {
    if ($lock) { $lock.Dispose() }
  }
  if ($Action -eq 'Rollback') {
    if ($record.exit -ne 2) { throw "Expected NSIS Abort (2), got $($record.exit)" }
    Assert-Protocols $exe HKCU
  } elseif ($record.exit -ne 0) { throw "NSIS $Action failed with exit $($record.exit)" }
  if ($ExecutableLock -eq 'Persistent') {
    # Only this explicit fixture expects builder's known leftover. The normal
    # smoke test still requires a completely clean installation directory.
    $failures = [Collections.Generic.List[string]]::new()
    $record.residue = @(Get-Residue $failures -IncludeFiles)
    if ($failures.Count -or ($record.residue -join ',') -ne 'install-directory,install-directory/OpenTV.exe') {
      throw "Expected only the locked executable, found $($record.residue -join ', ')"
    }
  } elseif ($Action -eq 'Uninstall') {
    $record.updaterCache = Test-Path (Join-Path $env:LOCALAPPDATA '@opentvdesktop-updater\installer.exe')
    $record.pending = Test-Path (Join-Path $env:LOCALAPPDATA '@opentvdesktop-updater\pending')
    $record.launcher = Test-Path (Join-Path $env:USERPROFILE '.opentv\run-mcp.mjs')
    $codex = Join-Path $env:USERPROFILE '.codex\config.toml'
    $record.codexReference = (Test-Path $codex) -and [bool](Select-String -LiteralPath $codex -Pattern 'mcp_servers\.opentv' -Quiet -ErrorAction SilentlyContinue)
    Assert-Clean -AfterUninstall
  } else { Assert-Installed }
} finally {
  $record.stages = @(Get-ChildItem -LiteralPath $dir -Filter '*.opentv-stage' -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime | ForEach-Object { Get-Content -Raw -LiteralPath $_.FullName } |
    Where-Object { $_ -match '^(install-init|installed|uninstall-init|uninstalled|executable-busy|executable-delete-timeout)$' })
  $record | ConvertTo-Json -Compress | Add-Content -LiteralPath $log
  if ($created) {
    try { Remove-Item -LiteralPath $dir -Recurse -Force } catch {
      if (!$record.lockTimeout) { throw }
      Write-Warning "Temporary directory cleanup after lock timeout failed: $_"
    }
  }
}
if ($ExecutableLock -and 'executable-busy' -notin $record.stages) { throw 'Lock was not exercised' }
if ($ExecutableLock -eq 'Persistent' -and 'executable-delete-timeout' -notin $record.stages) {
  throw 'Expected the bounded executable delete to time out'
}
if (($ExecutableLock -eq 'Transient' -or ($ReadOnlyExecutable -and !$ExecutableLock)) -and 'executable-delete-timeout' -in $record.stages) {
  throw 'Unexpected executable delete timeout'
}
if ($Action -eq 'Rollback') {
  if ('uninstall-init' -notin $record.stages -or 'uninstalled' -in $record.stages) {
    throw 'Expected an aborted upgrade uninstall'
  }
} elseif ($env:OPENTV_REQUIRE_NSIS_LOG -eq '1') {
  $expected = if ($Action -eq 'Uninstall') { 'uninstalled' } else { 'installed' }
  if ($expected -notin $record.stages) { throw "NSIS did not log $expected" }
}
