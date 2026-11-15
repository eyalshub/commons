# Registers (or with -Unregister removes) the "Commons serve" Task Scheduler task for the current user:
# at logon, hidden, scripts\serve.ps1; no time limit; restarted up to 3 times, 1 minute apart, if it fails; never two copies.
# Run once from the repository:  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\register-serve.ps1
param([switch]$Unregister)
$ErrorActionPreference = "Stop"
$name = "Commons serve"
if ($Unregister) {
  Unregister-ScheduledTask -TaskName $name -Confirm:$false
  Write-Output "removed task '$name'"
  exit 0
}
$script = Join-Path $PSScriptRoot "serve.ps1"
$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$script`"" -WorkingDirectory (Split-Path -Parent $PSScriptRoot)
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Write-Output "registered task '$name': starts at logon. Start it now with: Start-ScheduledTask -TaskName '$name'"
