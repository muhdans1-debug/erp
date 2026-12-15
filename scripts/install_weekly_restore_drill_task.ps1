# Registers a weekly Sunday 03:00 AM automated SQLite restore drill task
$repoRoot = Split-Path -Parent $PSScriptRoot
$scriptPath = Join-Path $repoRoot "scripts\weekly_backup_restore_drill.mjs"
$nodeExe = (Get-Command node -ErrorAction Stop).Source

$action = New-ScheduledTaskAction -Execute $nodeExe -Argument "`"$scriptPath`"" -WorkingDirectory $repoRoot
$trigger = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Sunday -At 3:00am
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries

Register-ScheduledTask -TaskName "AskarControl_WeeklyBackupRestoreDrill" -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Write-Host "[OK] Registered weekly scheduled restore drill: AskarControl_WeeklyBackupRestoreDrill (Sundays 03:00 AM)" -ForegroundColor Green
