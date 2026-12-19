[CmdletBinding()]
param(
  [int]$Port = 8920,
  [string]$HostAddress = "127.0.0.2",
  [switch]$NoBrowser
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$url = "http://${HostAddress}:$Port/"

function Get-RouterHealth {
  try {
    return Invoke-RestMethod -Uri "http://${HostAddress}:$Port/healthz" -TimeoutSec 3
  } catch {
    return $null
  }
}

$health = Get-RouterHealth
if (-not $health -or $health.version -ne "1.2.1") {
  Write-Host "Router Console 1.2 LAN is not running. Starting core and LAN integration..."
  & (Join-Path $root "start-router-background.ps1") -Port $Port
  if ($LASTEXITCODE -notin @(0, $null)) {
    throw "Failed to start Router Console 1.2 LAN."
  }
}

$deadline = (Get-Date).AddSeconds(15)
do {
  Start-Sleep -Milliseconds 300
  $health = Get-RouterHealth
} while (-not $health -and (Get-Date) -lt $deadline)

if (-not $health -or $health.version -ne "1.2.1") {
  throw "Router Console did not become healthy within 15 seconds."
}

$lanDeadline = (Get-Date).AddSeconds(10)
do {
  try {
    $lanHealth = Invoke-RestMethod -Uri "http://127.0.0.1:8895/lan/healthz" -TimeoutSec 2
  } catch {
    $lanHealth = $null
  }
  if ($lanHealth.service -eq "codex-router-lan-gateway") { break }
  Start-Sleep -Milliseconds 300
} while ((Get-Date) -lt $lanDeadline)

$qwenOnline = Get-NetTCPConnection -LocalPort 8890 -State Listen -ErrorAction SilentlyContinue

Write-Host ""
Write-Host "Router Console is ready."
Write-Host "WebUI : $url"
Write-Host "API   : http://127.0.0.1:$Port/v1"
Write-Host "Models: $($health.models.Count)"
if ($lanHealth.service -eq "codex-router-lan-gateway") {
  Write-Host "LAN gateway: http://127.0.0.1:8895/ (started with the main router)"
} else {
  Write-Warning "LAN gateway is not responding yet. Check its status in the main WebUI."
}
if ($qwenOnline) {
  Write-Host "Qwen4 : online (8890)"
} else {
  Write-Warning "Qwen4 is offline on port 8890. DeepSeek routes still work."
}

if (-not $NoBrowser) {
  Start-Process $url
}
