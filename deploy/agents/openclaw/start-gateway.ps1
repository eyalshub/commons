<#
.SYNOPSIS
  Starts the OpenClaw gateway outside any terminal or Claude Code session, so closing one does not stop it.

.DESCRIPTION
  With -Detached (the normal use) it starts itself again through WMI (Win32_Process.Create, parent WmiPrvSE) and returns.
  Without it, it loads the user-level variables the live config needs (never printed), stops a gateway already on the
  port, and runs `openclaw gateway run`, output appended to ~/.openclaw/gateway.log.
  Same pattern as Commons' scripts\serve.ps1 (handoff 2026-11-25: serve kept dying with the session that started it).

.EXAMPLE
  .\start-gateway.ps1 -Detached
#>
param([switch] $Detached)
$ErrorActionPreference = 'Stop'

if ($Detached) {
    $cmd = "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$PSCommandPath`""
    $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd; CurrentDirectory = $PSScriptRoot }
    if ($r.ReturnValue -ne 0) { throw "WMI could not start the gateway (code $($r.ReturnValue))" }
    Write-Host "gateway starting (pid $($r.ProcessId)); log: $(Join-Path $env:USERPROFILE '.openclaw\gateway.log')"
    exit 0
}

# A WMI-started process may not carry the user's variables: read them from the user's environment.
foreach ($name in 'OPENCLAW_GATEWAY_TOKEN', 'COMMONS_OPENCLAW_TOKEN', 'OPENCLAW_AGENT_SPACE', 'OPENCLAW_PROJECTS') {
    $value = [Environment]::GetEnvironmentVariable($name, 'User')
    if (-not $value) { throw "user variable $name is not set (README 'Left for the user')" }
    Set-Item "env:$name" $value
}
$port = 18789
$old = (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue).OwningProcess | Select-Object -First 1
if ($old) { Stop-Process -Id $old -Force -Confirm:$false }
$log = Join-Path $env:USERPROFILE '.openclaw\gateway.log'
Add-Content -Encoding utf8 $log "---- $(Get-Date -Format o) gateway starting"
& cmd.exe /d /c "openclaw gateway run >> `"$log`" 2>&1"
Add-Content -Encoding utf8 $log "---- $(Get-Date -Format o) gateway exited with code $LASTEXITCODE"
