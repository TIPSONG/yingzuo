@echo off
setlocal
cd /d "%~dp0"
if not defined ELECTRON_OVERRIDE_DIST_PATH if exist ".local\webui-runtime.txt" set /p ELECTRON_OVERRIDE_DIST_PATH=<".local\webui-runtime.txt"
set "YZ_WEBUI_EXE=%~dp0node_modules\electron\dist\electron.exe"
if defined ELECTRON_OVERRIDE_DIST_PATH set "YZ_WEBUI_EXE=%ELECTRON_OVERRIDE_DIST_PATH%\electron.exe"
if not exist "%YZ_WEBUI_EXE%" (
  echo Install the project dependencies with npm ci first.
  exit /b 1
)
if /i "%~1"=="stop" (
  start "" "%YZ_WEBUI_EXE%" "%~dp0." --webui --webui-stop
) else (
  start "" "%YZ_WEBUI_EXE%" "%~dp0." --webui
  if defined YINGZUO_WEBUI_HOME (echo Pairing file: "%YINGZUO_WEBUI_HOME%\Open-WebUI.html") else echo Pairing file: "%~dp0.local\webui\Open-WebUI.html"
)
