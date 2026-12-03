@echo off
title YWCA K60 - Pre-Flight Connection Check
echo ============================================================
echo   YWCA Nursery School - K60 Bridge Connection Diagnostic
echo ============================================================
cd /d "%~dp0"

where node >nul 2>nul
if %errorlevel% neq 0 (
  echo [ERROR] Node.js is NOT installed or not in PATH!
  echo Please install Node.js v20 LTS (64-bit) from https://nodejs.org
  echo Note: Windows 10 or Windows 11 (64-bit) is required.
  pause
  exit /b 1
)

if not exist "node_modules\" (
  echo Installing required packages (npm install)...
  call npm install --omit=dev
  if %errorlevel% neq 0 (
    echo [ERROR] npm install failed. Check internet connection and retry.
    pause
    exit /b 1
  )
)

if not exist ".env" (
  echo.
  echo [ACTION NEEDED] .env file not found!
  if exist ".env.example" (
    copy ".env.example" ".env" >nul
    echo Created .env from .env.example.
    echo Please paste your live CLOUD_API_URL and BIOMETRIC_SYNC_SECRET into .env, save, and re-run this script.
    notepad ".env"
  ) else (
    echo Please create a .env file with DEVICE_IP, CLOUD_API_URL, BIOMETRIC_SYNC_SECRET, and ALLOW_EXTERNAL_API=true.
  )
  pause
  exit /b 1
)

echo.
node check_setup.js
echo.
pause
