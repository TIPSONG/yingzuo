@echo off
setlocal
cd /d "%~dp0"
set "YZ_DESKTOP_EXE=%~dp0node_modules\electron\dist\electron.exe"
if defined ELECTRON_OVERRIDE_DIST_PATH set "YZ_DESKTOP_EXE=%ELECTRON_OVERRIDE_DIST_PATH%\electron.exe"
if not exist "%YZ_DESKTOP_EXE%" (
  echo Please install Node.js 22.12+ and run npm ci, then npm run desktop.
  pause
  exit /b 1
)
start "" "%YZ_DESKTOP_EXE%" "%~dp0."
