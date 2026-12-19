[CmdletBinding()]
param(
  [int]$Port = 8920,
  [string]$HostAddress = "127.0.0.2"
)

$ErrorActionPreference = "Stop"

try {
  $health = Invoke-RestMethod -Uri "http://${HostAddress}:$Port/healthz" -TimeoutSec 3
} catch {
  Write-Host "No Codex model router is responding on port $Port."
  exit 0
}

if ($health.service -ne "codex-model-router" -or $health.version -ne "1.2.1") {
  throw "Port $Port is used by a different service. Refusing to stop it."
}

$listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop |
  Select-Object -First 1
$process = Get-Process -Id $listener.OwningProcess -ErrorAction Stop

if ($process.ProcessName -ne "node") {
  throw "The listener on port $Port is not a Node.js process. Refusing to stop it."
}

Stop-Process -Id $process.Id -Force
Start-Sleep -Milliseconds 500

if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) {
  throw "Router process was stopped, but port $Port is still in use."
}

$lanStopScript = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) "stop-lan-gateway.ps1"
if (Test-Path -LiteralPath $lanStopScript) {
  try {
    $lanHealth = Invoke-RestMethod -Uri "http://127.0.0.1:8895/lan/healthz" -TimeoutSec 2
    if ($lanHealth.service -eq "codex-router-lan-gateway") {
      & $lanStopScript
    }
  } catch {
    # The gateway was already stopped with the core or auto-start was disabled.
  }
}

Write-Host "Codex model router and its LAN entry stopped."
