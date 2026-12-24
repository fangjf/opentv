param([ValidateSet('Block','Children','Remove')] [string]$Action, [string]$Root, [string]$Group, [string]$Installer, [string]$Control)
$ErrorActionPreference = 'Stop'
if ($Group -notmatch '^OpenTV-Sculta-[a-f0-9-]{36}$') { throw 'Invalid rule group' }
if ($Action -eq 'Remove') {
  Get-NetFirewallRule -Group $Group -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  return
}

# Windows program rules are per image, not inherited by child processes.
$programs = if ($Action -eq 'Block') {
  $Installer
  $Control
  Join-Path $Root 'OpenTV.exe'
} else {
  Get-ChildItem -LiteralPath $Root -Recurse -File -Filter '*.exe' |
    Where-Object FullName -ne (Join-Path $Root 'OpenTV.exe') | Select-Object -ExpandProperty FullName
}
$remote = @('0.0.0.0-126.255.255.255','128.0.0.0-255.255.255.255','::2-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff')
foreach ($program in $programs) {
  $name = [IO.Path]::GetFileName($program)
  New-NetFirewallRule -Group $Group -DisplayName "$Group $name" -Profile Any -Direction Outbound -Action Block -Program $program -RemoteAddress $remote | Out-Null
  Write-Output "Blocked outbound IPv4 and IPv6 except loopback for $name"
}
