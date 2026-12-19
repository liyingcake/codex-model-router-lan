[CmdletBinding()]
param(
  [int]$DiscoveryPort = 8896,
  [int]$TimeoutSeconds = 3,
  [switch]$Json,
  [switch]$AllAddresses
)

$ErrorActionPreference = "Stop"
$requestText = "CODEX_ROUTER_DISCOVER_V1"
$requestBytes = [System.Text.Encoding]::ASCII.GetBytes($requestText)
$client = [System.Net.Sockets.UdpClient]::new([System.Net.Sockets.AddressFamily]::InterNetwork)

try {
  $client.EnableBroadcast = $true
  $targets = [System.Collections.Generic.HashSet[string]]::new()
  $wifiNetworks = [System.Collections.Generic.List[object]]::new()
  [void]$targets.Add("255.255.255.255")

  $interfaces = [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()
  foreach ($adapter in $interfaces) {
    if ($adapter.OperationalStatus -ne [System.Net.NetworkInformation.OperationalStatus]::Up) {
      continue
    }
    if ($adapter.NetworkInterfaceType -eq [System.Net.NetworkInformation.NetworkInterfaceType]::Loopback) {
      continue
    }
    foreach ($unicast in $adapter.GetIPProperties().UnicastAddresses) {
      if ($unicast.Address.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) {
        continue
      }
      $address = $unicast.Address.GetAddressBytes()
      $mask = $unicast.IPv4Mask.GetAddressBytes()
      $broadcast = New-Object byte[] 4
      for ($index = 0; $index -lt 4; $index++) {
        $broadcast[$index] = [byte]([int]$address[$index] -bor (255 - [int]$mask[$index]))
      }
      [void]$targets.Add(([System.Net.IPAddress]::new($broadcast)).IPAddressToString)
      if ($adapter.NetworkInterfaceType -eq [System.Net.NetworkInformation.NetworkInterfaceType]::Wireless80211) {
        $wifiNetworks.Add([PSCustomObject]@{
          Address = $address
          Mask = $mask
        })
      }
    }
  }

  foreach ($target in $targets) {
    [void]$client.Send($requestBytes, $requestBytes.Length, $target, $DiscoveryPort)
  }

  $responses = [System.Collections.Generic.List[object]]::new()
  $seen = [System.Collections.Generic.HashSet[string]]::new()
  $deadline = (Get-Date).AddSeconds([Math]::Max(1, $TimeoutSeconds))
  while ((Get-Date) -lt $deadline) {
    if ($client.Available -le 0) {
      Start-Sleep -Milliseconds 50
      continue
    }
    $remote = [System.Net.IPEndPoint]::new([System.Net.IPAddress]::Any, 0)
    $data = $client.Receive([ref]$remote)
    try {
      $payload = [System.Text.Encoding]::UTF8.GetString($data) | ConvertFrom-Json
      if ($payload.protocol -ne "codex-router-lan-v1") {
        continue
      }
      if ($seen.Add([string]$payload.baseUrl)) {
        $responses.Add($payload)
      }
    } catch {
      # Ignore unrelated UDP packets on the discovery port.
    }
  }
} finally {
  $client.Dispose()
}

if (-not $AllAddresses -and $wifiNetworks.Count -gt 0) {
  $wifiResponses = [System.Collections.Generic.List[object]]::new()
  foreach ($response in $responses) {
    try {
      $candidate = [System.Uri]$response.baseUrl
      $address = [System.Net.IPAddress]::Parse($candidate.Host).GetAddressBytes()
      foreach ($network in $wifiNetworks) {
        $matchesWifi = $true
        for ($index = 0; $index -lt 4; $index++) {
          if (($address[$index] -band $network.Mask[$index]) -ne ($network.Address[$index] -band $network.Mask[$index])) {
            $matchesWifi = $false
            break
          }
        }
        if ($matchesWifi) {
          $wifiResponses.Add($response)
          break
        }
      }
    } catch {
      # Keep malformed responses out of the preferred Wi-Fi result.
    }
  }
  if ($wifiResponses.Count -gt 0) {
    $responses = $wifiResponses
  }
}

if ($responses.Count -eq 0) {
  Write-Error "No Codex LAN gateway answered on UDP port $DiscoveryPort. Check Wi-Fi, the gateway, and Windows Firewall."
  exit 1
}

if ($Json) {
  $responses | ConvertTo-Json -Depth 6
  exit 0
}

foreach ($response in $responses) {
  Write-Host "Name:          $($response.name)"
  Write-Host "Base URL:      $($response.baseUrl)"
  Write-Host "Catalog URL:   $($response.catalogUrl)"
  Write-Host "Authentication required: $($response.auth.required)"
  Write-Host ""
}

