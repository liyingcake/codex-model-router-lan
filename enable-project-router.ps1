[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$routerRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$projectRoot = Split-Path -Parent $routerRoot
$projectConfigDir = Join-Path $projectRoot ".codex"
$projectConfig = Join-Path $projectConfigDir "config.toml"
$template = Join-Path $routerRoot "qwen-router.config.toml"

try {
  $health = Invoke-RestMethod -Uri "http://127.0.0.1:8891/healthz" -TimeoutSec 5
} catch {
  throw "Router is not running on 8891. Start start-router.cmd first."
}

if (-not $health.ok) {
  throw "Router health check failed."
}

New-Item -ItemType Directory -Path $projectConfigDir -Force | Out-Null
if (Test-Path -LiteralPath $projectConfig) {
  $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
  Copy-Item -LiteralPath $projectConfig -Destination "$projectConfig.before-router-$stamp" -Force
}

Copy-Item -LiteralPath $template -Destination $projectConfig -Force
Write-Host "Enabled the three-model router for this project:"
Write-Host $projectRoot
Write-Host ""
Write-Host "Fully exit Codex Desktop and reopen it. New chats in this project will show three models."
