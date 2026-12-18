@echo off
rem Starts the newest Linux build (out\) inside UnstableAI-Ubuntu - its window opens on this desktop.
rem Its data (config, outputs, session) stays in Linux: /home/uai/UnstableAI
cd /d "%~dp0"
wsl.exe -d UnstableAI-Ubuntu -u root -- true >nul 2>nul || ( echo [run] UnstableAI-Ubuntu is not set up - run ubuntu_setup.bat first & pause & exit /b 1 )
wsl.exe -d UnstableAI-Ubuntu -u uai --cd "%~dp0." -- bash ./ubuntu_run.sh %*
if errorlevel 1 pause
