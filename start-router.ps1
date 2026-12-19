[CmdletBinding()]
param(
  [int]$Port = 8920,
  [string]$HostAddress = "127.0.0.2"
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$node = Get-Command node -ErrorAction Stop

try {
  $existingHealth = Invoke-RestMethod -Uri "http://${HostAddress}:$Port/healthz" -TimeoutSec 3
  if ($existingHealth.service -eq "codex-model-router" -and $existingHealth.version -eq "1.2.1") {
    Write-Host "Codex model router is already running on port $Port."
    Write-Host "Control panel: $($existingHealth.controlUrl)"
    Write-Host "Routes:"
    $existingHealth.models | ForEach-Object {
      Write-Host "  - $($_.routeId) -> $($_.providerId)"
    }
    Write-Host ""
    Write-Host "Leave this process running. Use stop-router.cmd to stop it."
    exit 0
  }
} catch {
  $portListener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
    Where-Object { $_.LocalAddress -in @($HostAddress, "0.0.0.0", "::") }
  if ($portListener) {
    throw "Port $Port is occupied by another service, not codex-model-router."
  }
}

Push-Location $root
try {
  $env:ROUTER_HOST = $HostAddress
  $env:ROUTER_PORT = [string]$Port
  if (-not $env:QWEN_BASE_URL) {
    $env:QWEN_BASE_URL = "http://127.0.0.1:8890/v1"
  }
  if (-not $env:DEEPSEEK_BASE_URL) {
    $env:DEEPSEEK_BASE_URL = "https://api.deepseek.com/v1"
  }
  if (-not $env:ROUTER_PROXY_URL) {
    $internetSettings = Get-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings" -ErrorAction SilentlyContinue
    if ($internetSettings.ProxyEnable -eq 1 -and $internetSettings.ProxyServer) {
      $proxyServer = [string]$internetSettings.ProxyServer
      if ($proxyServer -match "(?i)(?:https|http)=([^;]+)") {
        $proxyServer = $Matches[1]
      } else {
        $proxyServer = ($proxyServer -split ";")[0]
      }
      if ($proxyServer -notmatch "^[a-zA-Z][a-zA-Z0-9+.-]*://") {
        $proxyServer = "http://$proxyServer"
      }
      if ($proxyServer -match "^https?://") {
        $env:ROUTER_PROXY_URL = $proxyServer
      }
    }
  }
  if ($env:ROUTER_PROXY_URL) {
    Write-Host "Upstream proxy: $env:ROUTER_PROXY_URL"
  }

  & $node.Source (Join-Path $root "router.mjs")
  exit $LASTEXITCODE
} finally {
  Pop-Location
}
