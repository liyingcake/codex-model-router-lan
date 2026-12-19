[CmdletBinding()]
param(
  [int]$Port = 8920,
  [string]$HostAddress = "127.0.0.2",
  [string]$LogPrefix = "router"
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$node = Get-Command node -ErrorAction Stop

try {
  $health = Invoke-RestMethod -Uri "http://${HostAddress}:$Port/healthz" -TimeoutSec 3
  if ($health.service -eq "codex-model-router" -and $health.version -eq "1.2.1") {
    Write-Host "Codex model router is already running on port $Port."
    Write-Host "Control panel: $($health.controlUrl)"
    exit 0
  }
  throw "Port $Port is occupied by another router version ($($health.version))."
} catch {
  if ($_.Exception.Message -like "Port * is occupied by another router version*") {
    throw
  }
  $listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
    Where-Object { $_.LocalAddress -in @($HostAddress, "0.0.0.0", "::") }
  if ($listener) {
    throw "Port $Port is occupied by another service."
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

  $stdout = Join-Path $root "$LogPrefix.stdout.log"
  $stderr = Join-Path $root "$LogPrefix.stderr.log"
  $process = Start-Process `
    -FilePath $node.Source `
    -ArgumentList "router.mjs" `
    -WorkingDirectory $root `
    -WindowStyle Hidden `
    -RedirectStandardOutput $stdout `
    -RedirectStandardError $stderr `
    -PassThru

  $process.Id | Set-Content -LiteralPath (Join-Path $root "$LogPrefix.pid") -Encoding ascii

  $deadline = (Get-Date).AddSeconds(15)
  do {
    Start-Sleep -Milliseconds 300
    $listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
      Where-Object { $_.LocalAddress -eq $HostAddress }
  } while (-not $listener -and (Get-Date) -lt $deadline)

  if (-not $listener) {
    throw "Router did not start within 15 seconds. Check router.stderr.log."
  }

  $lanConfigPath = Join-Path $root "data\lan-gateway.json"
  $autoStartLan = $true
  if (Test-Path -LiteralPath $lanConfigPath) {
    try {
      $lanConfig = Get-Content -LiteralPath $lanConfigPath -Raw | ConvertFrom-Json
      $autoStartLan = $lanConfig.autoStart -ne $false
    } catch {
      Write-Warning "LAN gateway config could not be parsed. It will be checked by the main console."
    }
  }
  $lanHealthy = $false
  if ($autoStartLan) {
    $lanDeadline = (Get-Date).AddSeconds(12)
    do {
      try {
        $lanHealth = Invoke-RestMethod -Uri "http://127.0.0.1:8895/lan/healthz" -TimeoutSec 2
        if ($lanHealth.service -eq "codex-router-lan-gateway") {
          $lanHealthy = $true
          break
        }
      } catch {
        Start-Sleep -Milliseconds 300
      }
    } while ((Get-Date) -lt $lanDeadline)
  }

  Write-Host "Codex model router 1.2 LAN started in the background on port $Port."
  Write-Host "Control panel: http://${HostAddress}:$Port/"
  if ($autoStartLan) {
    if ($lanHealthy) {
      Write-Host "LAN gateway auto-started: http://127.0.0.1:8895/"
    } else {
      Write-Warning "Core is online, but the LAN gateway did not become healthy. Use the LAN panel in the main WebUI."
    }
  } else {
    Write-Host "LAN auto-start is disabled. Use the LAN panel in the main WebUI when needed."
  }
  if ($env:ROUTER_PROXY_URL) {
    Write-Host "Upstream proxy: $env:ROUTER_PROXY_URL"
  }
  Write-Host "PID: $($process.Id)"
} finally {
  Pop-Location
}
