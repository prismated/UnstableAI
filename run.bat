@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title UnstableAI

rem Once installed, run in a minimized console: this window closes right away, the app hides the
rem console while the splash shows and then puts it minimized on the taskbar (first-time setup and
rem --reinstall keep a normal console, to show the installation).
if defined UAI_CHILD goto started
if not exist "%~dp0venv\Scripts\python.exe" goto started
echo(%*| findstr /i /c:"--reinstall" >nul && goto started
set "UAI_CHILD=1"
start "UnstableAI" /min cmd /c ""%~f0" %*"
exit /b
:started

rem ---------------------------------------------------------------
rem  UnstableAI launcher
rem    run.bat                 start with the mode from config.json
rem    run.bat --browser       open in the default browser
rem    run.bat --webview       open in a stand-alone window
rem    run.bat --app           open as a chromeless Edge/Chrome window
rem    run.bat --no-ui         server only
rem    run.bat --reinstall     rebuild the venv packages
rem
rem  A splash screen shows while UnstableAI checks ComfyUI (comfy_url
rem  in config.json). If ComfyUI is not running and a ComfyUI folder is
rem  set (Preferences > ComfyUI, "comfyui_path"), it is started and the
rem  splash stays until ComfyUI answers.
rem ---------------------------------------------------------------

set "PYURL=https://www.nuget.org/api/v2/package/python/3.12.10"
set "LOCALPY=%~dp0python\tools\python.exe"
set "VENVPY=%~dp0venv\Scripts\python.exe"
set "PY="

if exist "%LOCALPY%" set "PY="%LOCALPY%""
if defined PY goto have_py

py -3 -c "import sys;sys.exit(0 if sys.version_info[:2]>=(3,10) else 1)" >nul 2>nul
if not errorlevel 1 set "PY=py -3"
if defined PY goto have_py

python -c "import sys;sys.exit(0 if sys.version_info[:2]>=(3,10) else 1)" >nul 2>nul
if not errorlevel 1 set "PY=python"
if defined PY goto have_py

python3 -c "import sys;sys.exit(0 if sys.version_info[:2]>=(3,10) else 1)" >nul 2>nul
if not errorlevel 1 set "PY=python3"
if defined PY goto have_py

echo [setup] Python 3.10+ was not found. Downloading a private copy into .\python ...
if not exist "%~dp0python" mkdir "%~dp0python"
set "PYZIP=%~dp0python\python.zip"

powershell -NoProfile -ExecutionPolicy Bypass -Command "try{[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12;Invoke-WebRequest -UseBasicParsing -Uri '%PYURL%' -OutFile '%PYZIP%';exit 0}catch{exit 1}"
if not errorlevel 1 goto unpack_py
echo [setup] PowerShell download failed - falling back to curl ...
curl -L --fail --retry 5 --retry-delay 2 -o "%PYZIP%" "%PYURL%"
if not errorlevel 1 goto unpack_py
echo [setup] curl failed - falling back to certutil ...
certutil -urlcache -split -f "%PYURL%" "%PYZIP%" >nul
if not errorlevel 1 goto unpack_py
echo.
echo [error] Could not download Python. Install Python 3.10+ from https://www.python.org/downloads/
echo         (tick "Add python.exe to PATH") and run this file again.
pause
exit /b 1

:unpack_py
tar -xf "%PYZIP%" -C "%~dp0python"
if errorlevel 1 powershell -NoProfile -Command "Expand-Archive -Force -Path '%PYZIP%' -DestinationPath '%~dp0python'"
if not exist "%LOCALPY%" (
  echo [error] Unpacking Python failed.
  pause
  exit /b 1
)
del "%PYZIP%" >nul 2>nul
set "PY="%LOCALPY%""

:have_py
%PY% "%~dp0tools\bootstrap.py" %*
if errorlevel 1 (
  echo.
  echo [error] Environment setup failed. See the messages above.
  %PY% -c "import ctypes;ctypes.windll.user32.ShowWindow(ctypes.windll.kernel32.GetConsoleWindow(),9)" >nul 2>nul
  pause
  exit /b 1
)

"%VENVPY%" -m app.main %*
if errorlevel 1 (
  echo.
  echo [error] UnstableAI stopped with an error.
  "%VENVPY%" -c "import ctypes;ctypes.windll.user32.ShowWindow(ctypes.windll.kernel32.GetConsoleWindow(),9)" >nul 2>nul
  pause
)
endlocal
