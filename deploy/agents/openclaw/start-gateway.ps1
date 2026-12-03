<#
.SYNOPSIS
  Starts the OpenClaw gateway outside any terminal or Claude Code session, so closing one does not stop it.

.DESCRIPTION
  With -Detached and the "OpenClaw gateway" logon task registered (register-gateway.ps1), it restarts that task
  (Stop-/Start-ScheduledTask), so only one watcher ever runs. Without the task, -Detached starts itself again through WMI (Win32_Process.Create, parent WmiPrvSE) and returns.
  Without it, it loads the user-level variables the live config needs (never printed), stops a gateway already on the
  port, and runs `openclaw gateway run` in its own hidden console, output appended to ~/.openclaw/gateway.log,
  restarting it when it stops (a Ctrl+C included). To stop it for good, stop this script's powershell first.
  Same pattern as Commons' scripts\serve.ps1 (handoff 2026-11-25: serve kept dying with the session that started it).

.EXAMPLE
  .\start-gateway.ps1 -Detached
#>
param([switch] $Detached)
$ErrorActionPreference = 'Stop'

# Warn only: under ~1.2 GB free the gateway pages, starts slowly and runs can outlast Open WebUI's wait (README "Memory").
$freeMB = [int]((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory / 1024)
if ($freeMB -lt 1200) { Write-Host "WARN low-memory: $freeMB MB free RAM, want 1200+ (close what you are not using)" }

if ($Detached) {
    # With the logon task registered, a second watcher would fight it over the port: restart through the task instead
    $task = 'OpenClaw gateway'
    if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName $task
        Start-ScheduledTask -TaskName $task
        Write-Host "restarted through the '$task' task (one watcher); log: $(Join-Path $env:USERPROFILE '.openclaw\gateway.log')"
        exit 0
    }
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
if ($old) {
  # its cmd parent holds the log open (>>) and Add-Content below fails until it exits (2026-11-29): stop both, then wait
  $ids = @($old) + @(Get-CimInstance Win32_Process -Filter "ProcessId=$old" | ForEach-Object { Get-CimInstance Win32_Process -Filter "ProcessId=$($_.ParentProcessId) AND Name='cmd.exe'" } | ForEach-Object ProcessId)
  Stop-Process -Id $ids -Force -Confirm:$false -ErrorAction SilentlyContinue
  Wait-Process -Id $ids -Timeout 30 -ErrorAction SilentlyContinue
}
$log = Join-Path $env:USERPROFILE '.openclaw\gateway.log'
# The gateway runs in its own hidden console: a Ctrl+C there (seen 2026-11-25, sender unknown, twice mid-run) stops the
# gateway only, and this loop restarts it after 10 seconds, at most 5 times in a row; a clean exit (code 0) ends it.
for ($try = 1; $try -le 5; $try++) {
    $started = Get-Date
    Add-Content -Encoding utf8 $log "---- $(Get-Date -Format o) gateway starting (try $try)"
    $p = Start-Process cmd.exe -ArgumentList '/d', '/c', "openclaw gateway run >> `"$log`" 2>&1" -WindowStyle Hidden -Wait -PassThru
    Add-Content -Encoding utf8 $log "---- $(Get-Date -Format o) gateway exited with code $($p.ExitCode)"
    if ($p.ExitCode -eq 0) { exit 0 }
    if ((Get-Date) - $started -gt [TimeSpan]::FromMinutes(10)) { $try = 0 }   # a stop after a long run starts the count again
    Start-Sleep -Seconds 10
}
