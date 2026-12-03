@echo off
cd /d "%~dp0"
if not exist "logs\" (
  echo No logs directory found yet. Start the bridge first using start_bridge.bat or install_autostart.bat.
  pause
  exit /b 0
)

for /f "delims=" %%f in ('dir /b /o-d "logs\bridge-*.log" 2^>nul') do (
  echo Opening latest log file: logs\%%f
  start notepad "logs\%%f"
  exit /b 0
)

echo Opening logs folder...
start "" "logs"
