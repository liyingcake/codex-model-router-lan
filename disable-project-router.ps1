[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$routerRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$projectRoot = Split-Path -Parent $routerRoot
$projectConfig = Join-Path $projectRoot ".codex\config.toml"

if (-not (Test-Path -LiteralPath $projectConfig)) {
  Write-Host "Project router config is not active."
  exit 0
}

$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$disabled = "$projectConfig.router-disabled-$stamp"
Move-Item -LiteralPath $projectConfig -Destination $disabled

Write-Host "Project router config disabled."
Write-Host "Saved as: $disabled"
Write-Host "Fully exit Codex Desktop and reopen it to return to the global DeepSeek configuration."
