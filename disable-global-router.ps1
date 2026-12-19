[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$codexHome = Join-Path $env:USERPROFILE ".codex"
$configPath = Join-Path $codexHome "config.toml"
$backupDir = Join-Path $codexHome "router-config-backups"
$pointerPath = Join-Path $backupDir "last-global-router-1.2-lan-backup.txt"

if (-not (Test-Path -LiteralPath $pointerPath)) {
  throw "No global router backup pointer was found."
}

$backupPath = (Get-Content -LiteralPath $pointerPath -Raw).Trim()
if (-not (Test-Path -LiteralPath $backupPath)) {
  throw "Global router backup is missing: $backupPath"
}

$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$disabledPath = Join-Path $backupDir "config.router-disabled-$stamp.toml"
if (Test-Path -LiteralPath $configPath) {
  Copy-Item -LiteralPath $configPath -Destination $disabledPath -Force
}

Copy-Item -LiteralPath $backupPath -Destination $configPath -Force

Write-Host "Global router config disabled."
Write-Host "Restored from: $backupPath"
Write-Host "Previous router config: $disabledPath"
Write-Host ""
Write-Host "Fully exit and reopen Codex Desktop."
