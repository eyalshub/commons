# Registers (or with -Unregister removes) the "OpenClaw gateway" Task Scheduler task for the current user:
# at logon, hidden, start-gateway.ps1 (not -Detached: Task Scheduler is already outside every session); no time limit;
# restarted up to 3 times, 1 minute apart, if it fails; never two copies. Same settings as scripts\register-serve.ps1.
# Run once from this folder:  powershell -NoProfile -ExecutionPolicy Bypass -File .\register-gateway.ps1
param([switch]$Unregister)
$ErrorActionPreference = "Stop"
$name = "OpenClaw gateway"
if ($Unregister) {
  Unregister-ScheduledTask -TaskName $name -Confirm:$false
  Write-Output "removed task '$name'"
  exit 0
}
$script = Join-Path $PSScriptRoot "start-gateway.ps1"
$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$script`"" -WorkingDirectory $PSScriptRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Write-Output "registered task '$name': starts at logon. Start it now with: Start-ScheduledTask -TaskName '$name'"
