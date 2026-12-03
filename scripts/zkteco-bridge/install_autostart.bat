@echo off
setlocal enabledelayedexpansion
title Install YWCA K60 Auto-Start Service (Direct node.exe)
echo ============================================================
echo   YWCA Nursery School - Install 24/7 Background Auto-Start
echo   Mode: Windows Task Scheduler (Direct node.exe / SYSTEM)
echo ============================================================
cd /d "%~dp0"

set "NODE_EXE="
for /f "delims=" %%i in ('where node 2^>nul') do (
  if not defined NODE_EXE set "NODE_EXE=%%i"
)

if not defined NODE_EXE (
  if exist "C:\Program Files\nodejs\node.exe" (
    set "NODE_EXE=C:\Program Files\nodejs\node.exe"
  ) else (
    echo [ERROR] Node.js is NOT installed or not in PATH!
    echo Please install the official 64-bit Node.js v20 LTS MSI installer
    echo into C:\Program Files\nodejs\ from https://nodejs.org
    pause
    exit /b 1
  )
)

echo Detected Node.js path: !NODE_EXE!

REM Verify Node.js is NOT inside a user-profile / AppData / nvm path
REM because NT AUTHORITY\SYSTEM requires a system-wide installation (e.g. C:\Program Files\nodejs\node.exe).
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$p = $env:NODE_EXE; ^
   if ($p -match '(\\Users\\|\\AppData\\|\\nvm\\|\\.fnm\\|\\.volta\\|\\scoop\\)') { exit 2 } else { exit 0 }"

if %errorlevel% equ 2 (
  echo.
  echo ============================================================
  echo   [WARNING] USER-PROFILE NODE.JS PATH DETECTED!
  echo   Found: !NODE_EXE!
  echo ============================================================
  if exist "C:\Program Files\nodejs\node.exe" (
    echo [INFO] Found system-wide Node.js at C:\Program Files\nodejs\node.exe.
    echo        Switching task executable to C:\Program Files\nodejs\node.exe automatically.
    set "NODE_EXE=C:\Program Files\nodejs\node.exe"
  ) else (
    echo NT AUTHORITY\SYSTEM cannot reliably run node.exe installed inside
    echo a user profile ^(Users / AppData / nvm^).
    echo.
    echo FIX: Install the official 64-bit Node.js v20 LTS .msi installer
    echo      system-wide into: C:\Program Files\nodejs\node.exe
    echo      Then re-run install_autostart.bat as Administrator.
    echo ============================================================
    pause
    exit /b 1
  )
)

if not exist "node_modules\" (
  echo Installing dependencies...
  call npm install --omit=dev
  if %errorlevel% neq 0 (
    echo [ERROR] npm install failed. Check internet connection and retry.
    pause
    exit /b 1
  )
)

if not exist ".env" (
  echo [ERROR] .env file is missing!
  echo Please run check_connection.bat first and verify all checks pass.
  pause
  exit /b 1
)

set "TASK_NAME=YWCA_K60_Attendance_Bridge"
set "WORK_DIR=%~dp0"

echo.
echo Registering Windows Task Scheduler job: %TASK_NAME%
echo   Executable : !NODE_EXE!
echo   Arguments  : bridge.js
echo   Directory  : %WORK_DIR%
echo   Account    : NT AUTHORITY\SYSTEM ^(AtStartup, hidden Session 0^)
echo.

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference = 'Stop'; ^
   $workDir = $env:WORK_DIR.TrimEnd('\'); ^
   $action = New-ScheduledTaskAction -Execute $env:NODE_EXE -Argument 'bridge.js' -WorkingDirectory $workDir; ^
   $trigger = New-ScheduledTaskTrigger -AtStartup; ^
   $principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\SYSTEM' -LogonType ServiceAccount -RunLevel Highest; ^
   $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1); ^
   Register-ScheduledTask -TaskName $env:TASK_NAME -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'YWCA School ZKTeco K60 Live Attendance Sync Bridge (Direct node.exe)' -Force | Out-Null; ^
   Start-ScheduledTask -TaskName $env:TASK_NAME; ^
   Start-Sleep -Seconds 2; ^
   $info = Get-ScheduledTask -TaskName $env:TASK_NAME; ^
   Write-Host ('[OK] Task registered and started! Current State: ' + $info.State)"

if %errorlevel% neq 0 (
  echo.
  echo [PERMISSION NEEDED] Could not register SYSTEM Scheduled Task.
  echo Please RIGHT-CLICK install_autostart.bat and choose "Run as administrator".
  pause
  exit /b 1
)

echo.
echo ============================================================
echo   SUCCESS! YWCA K60 Bridge is now running silently via node.exe!
echo   - Zero VBScript / zero popup window (runs in Session 0).
echo   - Starts automatically at PC boot (even before Windows login).
echo   - Auto-restarts within 1 minute if anything interrupts it.
echo   - Double-click view_logs.bat anytime to inspect live sync logs.
echo ============================================================
pause
