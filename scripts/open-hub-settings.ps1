[CmdletBinding()]
param(
    [ValidateRange(1024, 65535)]
    [int]$Port = 4173,

    [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$serverScript = Join-Path $PSScriptRoot 'hub-settings-server.mjs'
$node = Get-Command node -ErrorAction Stop
$url = "http://127.0.0.1:$Port/settings.html"
$previousPort = $env:DEV_HUB_SETTINGS_PORT

try {
    $env:DEV_HUB_SETTINGS_PORT = [string]$Port
    $server = Start-Process -FilePath $node.Source -ArgumentList @($serverScript) -WorkingDirectory $root -WindowStyle Hidden -PassThru
} finally {
    $env:DEV_HUB_SETTINGS_PORT = $previousPort
}

try {
    $ready = $false
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        if ($server.HasExited) {
            throw "Hub settings server exited before startup."
        }
        try {
            Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$Port/api/state" -TimeoutSec 1 | Out-Null
            $ready = $true
            break
        } catch {
            Start-Sleep -Milliseconds 100
        }
    }
    if (-not $ready) {
        throw "Hub settings server did not start on port $Port."
    }

    Write-Host "Hub settings: $url"
    Write-Host 'Close this window or press Ctrl+C to stop the local server.'
    if (-not $NoBrowser) {
        Start-Process $url
    }
    Wait-Process -Id $server.Id
} finally {
    if ($server -and -not $server.HasExited) {
        Stop-Process -Id $server.Id
    }
}

