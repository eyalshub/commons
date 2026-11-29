# Runs `commons serve` from this repository, keys from .env (never printed), output appended to .commons\serve.log.
# Started at logon by the "Commons serve" scheduled task (scripts\register-serve.ps1); can also be run by hand.
# A crash restarts serve after 10 seconds, at most 5 times in a row; a clean exit (code 0) ends the script.
# serve runs in its own hidden console: a Ctrl+C there (seen 2026-11-24/25, sender unknown) used to kill this loop
# too, since they shared a console, so nothing restarted it. Now it stops serve only, and this loop brings it back.
$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo
$log = Join-Path $repo ".commons\serve.log"
New-Item -ItemType Directory -Force (Split-Path $log) | Out-Null
# Stop-ScheduledTask ends this script but leaves serve running without a watcher (2026-11-26); the next start takes the port back
$old = (Get-NetTCPConnection -State Listen -LocalPort 4000 -ErrorAction SilentlyContinue).OwningProcess | Select-Object -First 1
if ($old) {
  # its cmd parent holds the log open (>>) and Add-Content below fails until it exits (2026-11-29): stop both, then wait
  $ids = @($old) + @(Get-CimInstance Win32_Process -Filter "ProcessId=$old" | ForEach-Object { Get-CimInstance Win32_Process -Filter "ProcessId=$($_.ParentProcessId) AND Name='cmd.exe'" } | ForEach-Object ProcessId)
  Stop-Process -Id $ids -Force -Confirm:$false -ErrorAction SilentlyContinue
  Wait-Process -Id $ids -Timeout 30 -ErrorAction SilentlyContinue
}
for ($try = 1; $try -le 5; $try++) {
  $started = Get-Date
  Add-Content -Encoding utf8 $log "---- $(Get-Date -Format o) serve starting (try $try)"
  # cmd does the redirection so node's stderr lines stay plain text (PowerShell 5.1 would wrap them as errors)
  $p = Start-Process cmd.exe -ArgumentList '/d', '/c', "node --env-file=.env src\cli.ts serve >> `"$log`" 2>&1" -WorkingDirectory $repo -WindowStyle Hidden -Wait -PassThru
  $code = $p.ExitCode
  Add-Content -Encoding utf8 $log "---- $(Get-Date -Format o) serve exited with code $code"
  if ($code -eq 0) { exit 0 }
  if ((Get-Date) - $started -gt [TimeSpan]::FromMinutes(10)) { $try = 0 } # a crash after a long run starts the count again
  Start-Sleep -Seconds 10
}
exit $code
