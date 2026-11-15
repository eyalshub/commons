# Runs `commons serve` from this repository, keys from .env (never printed), output appended to .commons\serve.log.
# Started at logon by the "Commons serve" scheduled task (scripts\register-serve.ps1); can also be run by hand.
# A crash restarts serve after a minute, at most 5 times; a clean exit (code 0) ends the script.
$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo
$log = Join-Path $repo ".commons\serve.log"
New-Item -ItemType Directory -Force (Split-Path $log) | Out-Null
for ($try = 1; $try -le 5; $try++) {
  $started = Get-Date
  Add-Content -Encoding utf8 $log "---- $(Get-Date -Format o) serve starting (try $try)"
  # cmd does the redirection so node's stderr lines stay plain text (PowerShell 5.1 would wrap them as errors)
  & cmd.exe /d /c "node --env-file=.env src\cli.ts serve >> `"$log`" 2>&1"
  $code = $LASTEXITCODE
  Add-Content -Encoding utf8 $log "---- $(Get-Date -Format o) serve exited with code $code"
  if ($code -eq 0) { exit 0 }
  if ((Get-Date) - $started -gt [TimeSpan]::FromMinutes(10)) { $try = 0 } # a crash after a long run starts the count again
  Start-Sleep -Seconds 60
}
exit $code
