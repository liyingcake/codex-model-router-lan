[CmdletBinding()]
param(
  [string]$HostAddress = "127.0.0.2"
)

$ErrorActionPreference = "Stop"
$routerRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$identity = Get-Content -LiteralPath (Join-Path $routerRoot "router-identity.json") -Raw | ConvertFrom-Json
$providerId = [string]$identity.providerId
$providerName = [string]$identity.providerName
$codexHome = Join-Path $env:USERPROFILE ".codex"
$configPath = Join-Path $codexHome "config.toml"
$backupDir = Join-Path $codexHome "router-config-backups"
$catalogPath = Join-Path $routerRoot "models.router.json"
$pointerPath = Join-Path $backupDir "last-global-router-1.2-lan-backup.txt"

try {
  $health = Invoke-RestMethod -Uri "http://${HostAddress}:8920/healthz" -TimeoutSec 5
} catch {
  throw "Router 1.2 LAN is not running on 8920. Start start-router.cmd first."
}

if ($health.service -ne "codex-model-router" -or $health.version -ne "1.2.1" -or -not $health.ok) {
  throw "Router health check failed."
}

if (-not (Test-Path -LiteralPath $configPath)) {
  throw "Codex config not found: $configPath"
}

if (-not (Test-Path -LiteralPath $catalogPath)) {
  throw "Router model catalog not found: $catalogPath"
}

New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$backupPath = Join-Path $backupDir "config.before-console-router-$stamp.toml"
Copy-Item -LiteralPath $configPath -Destination $backupPath -Force

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$text = [IO.File]::ReadAllText($configPath, $utf8NoBom)
$lines = [regex]::Split($text, "\r?\n")
$firstSection = -1
for ($index = 0; $index -lt $lines.Count; $index++) {
  if ($lines[$index] -match "^\s*\[") {
    $firstSection = $index
    break
  }
}

if ($firstSection -lt 0) {
  throw "Could not locate the first TOML section in $configPath."
}

$header = if ($firstSection -gt 0) {
  $lines[0..($firstSection - 1)]
} else {
  @()
}
$body = $lines[$firstSection..($lines.Count - 1)]

$header = $header | Where-Object {
  $_ -notmatch "^\s*(model|model_provider|model_catalog_json|model_reasoning_effort|web_search)\s*="
}

$skipLocalRouterSection = $false
$filteredBody = foreach ($line in $body) {
  if ($line -match "^\s*\[") {
    $skipLocalRouterSection =
      $line -match "^\s*\[model_providers\.(local_model_router|codex_router_console)\]\s*$"
  }
  if (-not $skipLocalRouterSection) {
    $line
  }
}

$routerHeader = @(
  'model = "deepseek-flash"',
  "model_provider = `"$providerId`"",
  'model_reasoning_effort = "high"',
  "model_catalog_json = `"$($catalogPath.Replace('\', '/'))`"",
  'web_search = "disabled"',
  ''
)

$routerSection = @(
  ''
  "[model_providers.$providerId]"
  "name = `"$providerName`""
  "base_url = `"http://${HostAddress}:8920/v1`""
  'wire_api = "responses"'
  'requires_openai_auth = false'
  'experimental_bearer_token = "local-router"'
  'supports_standalone_web_search = false'
)

$newText = (@($header) + $routerHeader + @($filteredBody) + $routerSection) -join "`r`n"
$candidatePath = Join-Path $backupDir "config.router-candidate-$stamp.toml"
[IO.File]::WriteAllText($candidatePath, $newText, $utf8NoBom)
[IO.File]::WriteAllText($configPath, $newText, $utf8NoBom)
[IO.File]::WriteAllText($pointerPath, $backupPath, $utf8NoBom)

try {
  $modelsJson = & codex debug models 2>$null | ConvertFrom-Json
  $slugs = @($modelsJson.models | ForEach-Object { $_.slug })
  foreach ($required in @("deepseek-flash", "deepseek-v4-pro", "qwen4-35b-a3b-basalt")) {
    if ($slugs -notcontains $required) {
      throw "Global Codex model catalog is missing $required."
    }
  }
} catch {
  Copy-Item -LiteralPath $backupPath -Destination $configPath -Force
  throw "Router config validation failed and was rolled back: $($_.Exception.Message)"
}

Write-Host "Global Codex router config enabled."
Write-Host "Backup: $backupPath"
Write-Host "Candidate: $candidatePath"
Write-Host "Models: deepseek-flash, deepseek-v4-pro, qwen4-35b-a3b-basalt"
Write-Host ""
Write-Host "Keep the router running, then fully exit and reopen Codex Desktop."
