@echo off
title Uninstall YWCA K60 Auto-Start Service
echo ============================================================
echo   YWCA Nursery School - Remove Background Auto-Start Task
echo ============================================================
cd /d "%~dp0"

set "TASK_NAME=YWCA_K60_Attendance_Bridge"

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$task = Get-ScheduledTask -TaskName $env:TASK_NAME -ErrorAction SilentlyContinue; ^
   if ($task) { ^
     Stop-ScheduledTask -TaskName $env:TASK_NAME -ErrorAction SilentlyContinue; ^
     Unregister-ScheduledTask -TaskName $env:TASK_NAME -Confirm:$false; ^
     Write-Host '[OK] Scheduled Task removed successfully.'; ^
   } else { ^
     Write-Host '[INFO] Scheduled Task was not installed.'; ^
   }"

echo Stopping any running bridge.js background processes...
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -like '*bridge.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; Write-Host ('Stopped PID ' + $_.ProcessId) }"

echo.
pause
