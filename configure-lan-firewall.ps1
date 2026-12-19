#Requires -RunAsAdministrator
[CmdletBinding()]
param(
  [int]$GatewayPort = 8895,
  [int]$DiscoveryPort = 8896
)

$ErrorActionPreference = "Stop"
$nodePath = (Get-Command node -ErrorAction Stop).Source
$tcpName = "Codex Router LAN Gateway TCP $GatewayPort"
$udpName = "Codex Router LAN Discovery UDP $DiscoveryPort"

if (-not (Get-NetFirewallRule -DisplayName $tcpName -ErrorAction SilentlyContinue)) {
  New-NetFirewallRule `
    -DisplayName $tcpName `
    -Description "Allow the authenticated Codex LAN gateway only from the local subnet." `
    -Direction Inbound `
    -Action Allow `
    -Profile Private,Public `
    -Protocol TCP `
    -LocalPort $GatewayPort `
    -Program $nodePath `
    -RemoteAddress LocalSubnet | Out-Null
}

if (-not (Get-NetFirewallRule -DisplayName $udpName -ErrorAction SilentlyContinue)) {
  New-NetFirewallRule `
    -DisplayName $udpName `
    -Description "Allow Codex LAN discovery only from the local subnet." `
    -Direction Inbound `
    -Action Allow `
    -Profile Private,Public `
    -Protocol UDP `
    -LocalPort $DiscoveryPort `
    -Program $nodePath `
    -RemoteAddress LocalSubnet | Out-Null
}

Write-Host "Firewall rules are ready for the local subnet:"
Write-Host "  TCP $GatewayPort -> Codex LAN gateway"
Write-Host "  UDP $DiscoveryPort -> Codex LAN discovery"
Write-Host "The local router on TCP 8920 is not opened by these rules."

