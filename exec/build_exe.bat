@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title Building UnstableAI.exe
rem ------------------------------------------------------------------
rem  Builds UnstableAI.exe with Python, pywebview (WebView2) and all
rem  packages inside - no Python or venv needed where it runs.
rem
rem    build_exe.bat            exec\UnstableAI.exe - one file, everything inside
rem    build_exe.bat folder     exec\UnstableAI\UnstableAI.exe + runtime\ beside it
rem
rem  Uses the project's venv (made by run.bat). Run run.bat once first.
rem ------------------------------------------------------------------
set "ROOT=%~dp0.."
set "PY=%ROOT%\venv\Scripts\python.exe"
if not exist "%PY%" (
  echo [build] %PY% not found - start UnstableAI once with run.bat so it creates its venv, then run this again.
  pause & exit /b 1
)
set "UAI_FOLDER="
if /i "%~1"=="folder" set "UAI_FOLDER=1"

echo [build] installing / updating PyInstaller in the venv ...
"%PY%" -m pip install --disable-pip-version-check -q --upgrade "pyinstaller>=6.6" pyinstaller-hooks-contrib
if errorlevel 1 ( echo [build] pip failed & pause & exit /b 1 )
"%PY%" -m pip install --disable-pip-version-check -q -r "%ROOT%\requirements.txt" -r "%ROOT%\requirements-optional.txt"

echo [build] building - this takes a few minutes ...
"%PY%" -m PyInstaller --noconfirm --clean --log-level WARN --distpath "%~dp0." --workpath "%~dp0build" "%~dp0UnstableAI.spec"
if errorlevel 1 ( echo [build] PyInstaller failed - see the messages above & pause & exit /b 1 )
rmdir /s /q "%~dp0build" 2>nul

if defined UAI_FOLDER (
  echo.
  echo [build] done: %~dp0UnstableAI\UnstableAI.exe
  echo         Copy or move the whole UnstableAI folder; the exe needs its runtime folder beside it.
) else (
  echo.
  echo [build] done: %~dp0UnstableAI.exe  - a single file, put it in any folder
)
echo         On its first start it creates config\ (config.json with comfyui_path "PATH HERE",
echo         panels.json), outputs\ and session\ next to the exe and asks where ComfyUI is.
pause
