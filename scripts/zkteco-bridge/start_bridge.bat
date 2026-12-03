@echo off
title YWCA K60 Attendance Bridge (Foreground)
echo ============================================================
echo   YWCA Nursery School - ZKTeco K60 Biometric Bridge Daemon
echo ============================================================
cd /d "%~dp0"

where node >nul 2>nul
if %errorlevel% neq 0 (
  echo [ERROR] Node.js is not installed or not in PATH!
  echo Please install Node.js v18 or v20 LTS (64-bit).
  pause
  exit /b 1
)

if not exist "node_modules\" (
  echo Installing required packages...
  call npm install --omit=dev
)

if not exist ".env" (
  echo [ERROR] .env configuration file is missing!
  echo Run check_connection.bat first to create and configure .env.
  pause
  exit /b 1
)

echo Starting live bridge daemon (Press Ctrl+C to stop)...
echo Logs are also saved automatically to logs\bridge-YYYY-MM-DD.log
echo.
node bridge.js
if %errorlevel% neq 0 (
  echo.
  echo [ERROR] Bridge process exited with code %errorlevel%
  pause
)
