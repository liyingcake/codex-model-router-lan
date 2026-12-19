[CmdletBinding()]
param(
  [int]$Port = 8895
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$node = Get-Command node -ErrorAction Stop
$healthUrl = "http://127.0.0.1:$Port/lan/healthz"

try {
  $health = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 3
  if ($health.service -eq "codex-router-lan-gateway") {
    Write-Host "Codex LAN gateway is already running on port $Port."
    exit 0
  }
} catch {
  $listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
  if ($listener) {
    throw "Port $Port is occupied by another service."
  }
}

Push-Location $root
try {
  $stdout = Join-Path $root "lan-gateway.stdout.log"
  $stderr = Join-Path $root "lan-gateway.stderr.log"
  $process = Start-Process `
    -FilePath $node.Source `
    -ArgumentList "lan-gateway.mjs" `
    -WorkingDirectory $root `
    -WindowStyle Hidden `
    -RedirectStandardOutput $stdout `
    -RedirectStandardError $stderr `
    -PassThru

  $process.Id | Set-Content -LiteralPath (Join-Path $root "lan-gateway.pid") -Encoding ascii

  $deadline = (Get-Date).AddSeconds(15)
  $healthy = $false
  do {
    Start-Sleep -Milliseconds 300
    try {
      $health = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2
      if ($health.service -eq "codex-router-lan-gateway") {
        $healthy = $true
        break
      }
    } catch {
      if ($process.HasExited) {
        throw "LAN gateway exited during startup. Check lan-gateway.stderr.log."
      }
    }
  } while ((Get-Date) -lt $deadline)

  if (-not $healthy) {
    throw "LAN gateway did not become healthy within 15 seconds. Check lan-gateway.stderr.log."
  }

  Write-Host "Codex LAN gateway started in the background on port $Port."
  Write-Host "Health: $healthUrl"
  Write-Host "PID: $($process.Id)"
} finally {
  Pop-Location
}

