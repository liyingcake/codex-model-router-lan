[CmdletBinding()]
param(
  [int]$Port = 8895
)

$ErrorActionPreference = "Stop"
$healthUrl = "http://127.0.0.1:$Port/lan/healthz"

try {
  $health = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 3
} catch {
  Write-Host "No Codex LAN gateway is responding on port $Port."
  exit 0
}

if ($health.service -ne "codex-router-lan-gateway") {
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
  throw "The LAN gateway process stopped, but port $Port is still in use."
}
Write-Host "Codex LAN gateway stopped. The local router on port 8920 was not changed."

